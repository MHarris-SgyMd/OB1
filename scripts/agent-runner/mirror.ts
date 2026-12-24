/**
 * mirror.ts — the approvals mirrored onto `agent-ready` (SMD-5000 PR 2b; docs/agent-runner.md, "Choosing a ticket" and
 * "Decided by the maintainer, 2026-12-20", decision 2). The label approves nothing since PR 2a: it is put on a Backlog
 * ticket with an approval the runner counts, and taken off a Backlog ticket with none, so a person reading the board
 * sees which tickets are approved for the runner (whether a run would take one is the selection's other checks too). A
 * ticket in another state is a person's or the runner's own (its move to In Progress puts the label on, board.ts
 * `moveToInProgress`, and its hand-back takes it off), and one handed back to a person is the person's: neither is
 * touched.
 *
 * `mirrorPlan` is pure, over the selection's own reads (dry-run.ts `dryRun`): the dry run prints it, the tick applies
 * it (`mirrorLabels`). A label is taken off only after that ticket's own reads, its row and its approvals read again,
 * since the listing the selection read could miss an approval written or replaced between its pages. A ticket whose
 * run records can't say is left as it is: no approval counts for it then, which says nothing of its approval. At most
 * MIRROR_TICKETS tickets a tick are worked on, each add a write, each removal its reads and maybe a write; the rest wait
 * for the next. The first read or write that fails ends the mirror for the tick, said, so a Linear under strain (a rate
 * limit) is not asked again by it: the mirror never fails a tick. It runs when a tick's selection runs, so not while the
 * gates are closed.
 */

import type { Gql } from "../../db/linear-api.ts";
import { readTicketApprovals } from "./approvals.ts";
import { setReadyLabel } from "./board.ts";
import { readBoard, type Board, type Config, type Fetch } from "./facts.ts";
import { approvalVerdict, type ApprovalFacts, type Ticket, type Verdict } from "./select.ts";

/**
 * Tickets the mirror works on a tick at most, adds and removes together, each counted whether it wrote or not: Linear's
 * rate limit is shared with the run's own writes (review pass 1: writes alone were counted).
 */
export const MIRROR_TICKETS = 10;

/** What the mirror reads of the selection: the board, the verdicts, the labelled Backlog tickets no approval counts for, the approvals. */
export type MirrorInput = { board: Board; verdicts: Verdict[]; labelled?: string[]; approvals: ApprovalFacts };

/** The tickets to label (`add`, with the approval each passed on) and to unlabel (`remove`), in the order they are written. */
export type MirrorPlan = { add: { identifier: string; by: string }[]; remove: string[] };

/** A Backlog ticket, by its state's name and type, as the selection's board check reads it. */
const inBacklog = (t: Pick<Ticket, "stateType" | "stateName">): boolean => t.stateType === "backlog" && t.stateName === "Backlog";

/**
 * The mirror's plan: label each Backlog ticket on the board whose verdict passed the approval check and doesn't carry the
 * label or the hand-back label; unlabel each Backlog ticket the selection read labelled with no approval that counts,
 * but one whose run records can't say (review pass 1: an unreadable record held every ticket, and the mirror took the
 * label off approved ones), and one the runner holds: its last run not ended, or published with its draft PR open
 * (review pass 2: a published ticket dragged back to Backlog, or one whose move to In Progress is owed, read as no
 * approval, and the rework rule then read the label's absence, and step 0's put-back, as a person's act). With no
 * labelled list read, nothing is unlabelled.
 */
export function mirrorPlan(input: MirrorInput): MirrorPlan {
  const { readyLabelId, handedBackLabelId } = input.board;
  const verdictOf = new Map(input.verdicts.map((v) => [v.identifier, v]));
  const add = input.board.tickets
    .filter((t) => inBacklog(t) && !t.labelIds.includes(readyLabelId) && !t.labelIds.includes(handedBackLabelId))
    .flatMap((t) => {
      const a = verdictOf.get(t.identifier)?.approval;
      return a ? [{ identifier: t.identifier, by: a.decider.name }] : [];
    });
  /**
   * Whether the runner's records say the ticket is no run's of its own now: none, or its last one ended. A run's record
   * keeps no outcome until it ends, a published one's until its PR does (approvals.ts `attemptEnd`), so an outcome is
   * the end; review pass 2's mutant of a second test, of `endsAt`, could not be told from it.
   */
  const free = (id: string): boolean => {
    const last = input.approvals.lastRun(id);
    return last === null || (!("unreadable" in last) && last.outcome !== null);
  };
  return { add, remove: (input.labelled ?? []).filter(free) };
}

/** What the mirror reads and writes through: Linear, the brain's fetch and key, and the config. */
export type MirrorDeps = { gql: Gql; fetch: Fetch; brainKey: string | null; cfg: Config };

/**
 * Applies the plan, MIRROR_TICKETS tickets at most, and answers a line for each ticket it wrote or couldn't read. An add
 * is written as planned. A remove is written only once that ticket, read again, is still a Backlog ticket labelled
 * `agent-ready` and not handed back, and its own approvals, read again, give no approval the runner counts (select.ts
 * `approvalVerdict`, with the selection's last runs). The first read or write that fails ends the mirror for the tick.
 */
export async function mirrorLabels(input: MirrorInput, deps: MirrorDeps): Promise<string[]> {
  const plan = mirrorPlan(input);
  const out: string[] = [];
  const { readyLabelId, handedBackLabelId } = input.board;
  const read = input.approvals.read;
  type Step = { kind: "add"; identifier: string; by: string } | { kind: "remove"; identifier: string };
  const steps: Step[] = [...plan.add.map((a) => ({ kind: "add" as const, ...a })), ...("unreadable" in read ? [] : plan.remove.map((identifier) => ({ kind: "remove" as const, identifier })))];
  let worked = 0;
  for (const step of steps) {
    if (worked >= MIRROR_TICKETS) {
      out.push(`mirror: ${MIRROR_TICKETS} tickets this tick; ${steps.length - worked} more wait for the next`);
      break;
    }
    worked++;
    const { identifier } = step;
    if (step.kind === "add") {
      const r = await setReadyLabel(deps.gql, identifier, readyLabelId, true);
      if (!r.ok) {
        out.push(`mirror: agent-ready not put on ${identifier}: ${r.detail}; the mirror stops for this tick`);
        break;
      }
      if (r.changed) out.push(`mirror: agent-ready put on ${identifier} (approved by ${step.by})`);
      continue;
    }
    if ("unreadable" in read) break;
    let row: Ticket | undefined;
    try {
      row = (await readBoard(deps.gql, deps.cfg, [identifier])).tickets.find((t) => t.identifier === identifier);
    } catch (e) {
      out.push(`mirror: ${identifier} couldn't be read again, its label left: ${String((e as Error)?.message ?? e).slice(0, 160)}; the mirror stops for this tick`);
      break;
    }
    if (!row || !inBacklog(row) || !row.labelIds.includes(readyLabelId) || row.labelIds.includes(handedBackLabelId)) continue;
    const own = await readTicketApprovals(deps.fetch, deps.cfg, deps.brainKey, identifier);
    if ("unreadable" in own) {
      out.push(`mirror: ${identifier}'s approvals couldn't be read again, its label left: ${own.unreadable}; the mirror stops for this tick`);
      break;
    }
    const verdict = approvalVerdict(row, { read: { ownAgentId: read.ownAgentId, tickets: [identifier], of: () => own }, lastRun: input.approvals.lastRun });
    if (verdict.approval) continue;
    const r = await setReadyLabel(deps.gql, identifier, readyLabelId, false);
    if (!r.ok) {
      out.push(`mirror: agent-ready not taken off ${identifier}: ${r.detail}; the mirror stops for this tick`);
      break;
    }
    if (r.changed) out.push(`mirror: agent-ready taken off ${identifier} (no approval the runner counts: ${verdict.reasons[0] ?? "none"})`);
  }
  return out;
}
