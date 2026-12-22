/**
 * preflight/schema/shared.ts — what more than one area of the direct-connection block reads (SMD-4720): the
 * remedies' sentences, 046's key rule (keyRuleHolds), and the words the pass and worker rows share. Each moved from
 * preflight.ts as it was.
 */

import { REAPPLY_COMMAND } from "../../../db/plan-config.mjs";
import type { ReembedDown } from "../../brain-info.ts";
import { restartCommand, startRefusalRemedy } from "../../../db/pass-remedies.mjs";

/** The sleep scheduler's passes waiting at their start for the provider (SMD-2752), or mid-pass for one that stopped answering (SMD-2905), as its `sleep` and `consolidate pass` rows both say them. */
export const providerWaitWords = (passes: readonly string[], midPass = false) => `${passes.map((p) => (p === "reembed" ? "re-embed" : p)).join(" and ")} waiting for the provider ${midPass ? "mid-pass" : `at ${passes.length > 1 ? "their" : "its"} start`}`;
/** Both waits a row can carry, the start's first: what a reader acts on (SMD-2905). */
export const allWaitWords = (start: readonly string[] | null, midPass: readonly string[] | null) =>
  [start?.length ? providerWaitWords(start) : null, midPass?.length ? providerWaitWords(midPass, true) : null].filter((w) => w !== null).join(", and ");
/**
 * What mends the cause that set the sleep scheduler's re-embed down for a
 * period (heartbeat:sleep's `aside`, SMD-2679 PR 4b): a refusal's remedy as a
 * re-embed follower's, and the scheduler's own words for the rest. An
 * outage's names a thought that crashes the provider as a cause of one that
 * comes back every period, and how to find it (SMD-4254): the scheduler waits
 * out an outage that made a thought a suspect up to 2 min a wait and 4 min of
 * isolation a period, the retries between the waits counted (db/sleep.ts's
 * REEMBED_THOUGHT_WAIT_MS and REEMBED_THOUGHT_PERIOD_MS), and a crashing
 * thought costs four waits, so one that keeps the provider down about 80 s or
 * more a crash is set down at the cap, retried at a later period, and the
 * scheduler backs off between such tries (ThoughtWaitBackoff).
 */
export const reembedDownRemedy = (kind: ReembedDown, stopped = false, ownTimeout = false): string =>
  kind === "outage" ? "its provider did not answer: check it, and the embedding provider row here (--deep calls it) — or, if it comes back every period, a thought whose embedding crashes the provider for longer than the scheduler waits on such outages (2 min a wait, 4 min of isolation a period, the retries between the waits counted; a crashing thought takes four waits, so one whose crash lasts about 80 s or more is never failed, and the scheduler then sets re-embed down at once at such an outage for 4 min, then 8, 16, … up to an hour between tries, its suspects moved behind the pool so the backlog is re-embedded meanwhile), which its log names at each period's start: the same thought id \"goes back to the pool unrecorded\""
  // Under OB1_SLEEP_STATEMENT_TIMEOUT 0 the role's or the database's own timed it out, as the claim passes' held fix says (review pass 3 of SMD-3379 PR 1c-4b).
  : kind === "statement" ? `a statement passed ${ownTimeout ? "the role's or the database's own statement_timeout" : "its statement_timeout"}, which its log names: ${ownTimeout ? "set OB1_SLEEP_STATEMENT_TIMEOUT above theirs (a startup setting beats it), or raise theirs," : "raise OB1_SLEEP_STATEMENT_TIMEOUT"} in deploy/.env${stopped ? "" : `, then ${restartCommand("sleep", null)}`}`
  : kind === "failed" ? "it ended by itself, and its log gives the reason"
  // A setting the scheduler reads once, at its start (review pass 3: a follower's words alone) — where a
  // setting can be the cause; a stopped scheduler's restart is its own fix (review pass 4: said twice).
  : kind === "provider" || kind === "model" || kind === "egress"
    ? `${startRefusalRemedy(kind, "reembed")} — a setting changed in deploy/.env is read once, so recreate sleep after it (and api, for the embedding's)${stopped ? "" : `: ${restartCommand("sleep", null)}`}`
  : startRefusalRemedy(kind, "reembed");
export const APPLY_046 = "Apply db/migrations/046_thought_audit_event_shape.sql.";
export const APPLY_060 = "Apply db/migrations/060_append_then_project.sql.";
export const APPLY_061 = "Apply db/migrations/061_derivations.sql.";
export const APPLY_073 = "Apply db/migrations/073_thought_trust_on_the_row.sql.";
/**
 * The part decisions' file (SMD-4446 PR 3b-1) last defines review_settled_part, under one more argument, and drops
 * the six-argument form 151 makes. 151 applied by hand, which the chain asks for, makes that form again beside it,
 * and a call of six arguments or fewer is then refused as not unique (measured: test-schema's section for the file).
 * So where the seven-argument form stands, the chain is followed by that file, which drops the older form. On a
 * brain from before the file nothing is added: the migrator applies it in its turn, and its guard would refuse a
 * hand apply ahead of 166's helpers. The file by the name the tree gives it: test-preflight reads the name from the
 * tree, so a renumber fails its row until this follows.
 */
export const PART_DECISIONS_FILE = "171_part_decisions.sql";

/**
 * The valid window's file (SMD-2011 PR 2a), by the name the tree gives it: it last defines thought_validity, carrying
 * the partly settled file's read whole with the window beside the validity state, and adds ob1_windows_of, by whose
 * presence the remedy knows the file stands. test-preflight reads the name from the tree.
 */
export const WINDOW_READS_FILE = "181_window_reads.sql";
/**
 * 046's rule — the kind from the key, never the payload — stands when the audit
 * trigger's body carries its sentinel (046) or calls ob1_append_thought_event
 * and THAT body carries it (055). A trigger that calls the function it is
 * judged by, not the function's mere presence: 025 re-applied by hand beside
 * 055's function reads no key, and the function nobody calls proves nothing.
 */
export const keyRuleHolds = (trigSrc: string, appendSrc: string): boolean =>
  /ob1_append_thought_event\(/.test(trigSrc) ? /ob1:audit-event-from-the-key/.test(appendSrc) : /ob1:audit-event-from-the-key/.test(trigSrc);
/**
 * Where the ledger already records the migration a check finds absent — a
 * body removed or replaced from outside the migrations — "apply it" is a
 * loop: a plain run skips a recorded file. The migrator's re-run is the remedy
 * (SMD-1193); the 014, 019 and 023 remedies read the ledger the same way.
 */
export const REAPPLY = `The ledger records that migration but the schema installed is older — a body put there or removed from outside the migrations (an earlier migration re-applied by hand, a vendored schema's CREATE OR REPLACE or DROP; SMD-1250): re-apply the recorded migrations with the migrator — ${REAPPLY_COMMAND} — with the server and every worker stopped; a plain run skips a recorded file.`;
