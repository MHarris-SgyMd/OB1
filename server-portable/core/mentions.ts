/**
 * record_thought_mentions (SMD-3339 PR 2): a caller's statement of a thought's
 * entity mentions from one source, through migration 162's function of the
 * same name. The vendored writers that recorded mentions through SQL
 * (recipes/atomizer's entity-resolver, recipes/authorship-edges) are to
 * become REST clients of it (SMD-2140, SMD-2141).
 */

import { UUID_RE } from "../store.ts";
import type { Principal } from "../auth.ts";
import type { Ctx } from "./context.ts";
import { ok, refuse, type Outcome } from "./refusal.ts";
import { actorOf, targetNamed } from "./writes.ts";
import type { Input } from "./schemas.ts";

/**
 * What a statement did: the thought (by its id, and the client_key that named
 * it), the source and the key it is recorded under, and 162's counts — the
 * entities added, withdrawn and re-stated, those standing under the key after,
 * those another source's row holds, those that took over an extraction's row,
 * the entities created, the names the gate refused or retyped, the entities
 * pruned, whether the extraction went back to the pool — and the audit event,
 * null when nothing moved.
 */
export type MentionsRecorded = {
  id: string; byClientKey?: string; source: string; key: string;
  added: number; removed: number; changed: number; mentions: number; heldElsewhere: number; tookOver: number;
  newEntities: number; refused: number; retyped: number; prunedEntities: number; requeued: number; event: string | null;
  caller: string;
};
export type MentionsCode = "NOT_FOUND" | "REFUSED_MENTION" | "THOUGHT_MENTIONS_BUSY";

/** 162's words for the one mention fault the schema cannot see: 016's normalize_entity_name makes nothing of the name. */
const NORMALISES_TO_NOTHING = /has a name that normalises to nothing$/;

export async function recordThoughtMentions(ctx: Ctx, principal: Principal, { id: name, source, mentions }: Input<"record_thought_mentions">): Promise<Outcome<MentionsRecorded, MentionsCode>> {
  // A name that is no uuid names no thought, by id or by key; else the thought by id, else by client_key (SMD-3314).
  if (!UUID_RE.test(name)) return refuse({ code: "NOT_FOUND", retryable: false, id: name.slice(0, 80) });
  const target = await targetNamed(ctx, principal, name);
  const id = target.id.toLowerCase();
  const named = target.byClientKey ? { byClientKey: target.byClientKey } : {};
  const result = await (await ctx.store()).recordThoughtMentions({ id, source, mentions, actor: actorOf(ctx, principal) });
  if (!result.ok) {
    switch (result.error) {
      case "NOT_FOUND": return refuse({ code: "NOT_FOUND", retryable: false, id });
      case "BUSY": return refuse({ code: "THOUGHT_MENTIONS_BUSY", retryable: true, id });
      case "BAD_MENTIONS":
        if (result.index !== null && NORMALISES_TO_NOTHING.test(result.message)) return refuse({ code: "REFUSED_MENTION", retryable: false, id, index: result.index, problem: "name_normalises_to_nothing" });
        break;
      case "BAD_SOURCE": break;
    }
    // The schema holds 162's source rule and every mention rule but the name's normal form: the database refusing what
    // the schema admits means the two have diverged — a fault, not the caller's.
    throw new Error(`record_thought_mentions: the database refused what the schema admits (${result.error}: ${result.message})`);
  }
  // No action-log row: 034's log is click-through relevance, and a statement of mentions is no search.
  const { ok: _, ...recorded } = result;
  return ok({ ...recorded, ...named, caller: principal.name });
}
