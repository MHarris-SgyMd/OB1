/**
 * precheck.ts — the reads before a publish (SMD-4087 cut 3b-2a; docs/agent-runner.md, "A run, step by step" step 8).
 * A run takes about an hour, and a person may act on its ticket meanwhile. So before the runner pushes, it reads the
 * ticket and its work again, as the selection read them:
 *
 *   - the ticket is still in the state the runner left it in (In Progress, or either In Progress or Backlog when the
 *     move's reply was lost), still labelled for the runner by the maintainer, unassigned and undelegated, with no
 *     open blocker, and its title and description are the text the brief carried;
 *   - "nobody's work" (CLAUDE.md step 1) holds, counting none of the run's own work (its claim, its branch at the
 *     gated commit, the App's PR from it): no other branch, worktree, open PR or claim names the ticket, and no PR
 *     of the run's gated commit, from its branch, was merged or closed.
 *
 * Any reason found hands the ticket to a person (publish.ts `precheck`); a read that throws leaves the publish owed,
 * to be tried again, and so do claims that can't be read, which are the brain's outage, not someone's work. The readers are facts.ts's and the rules select.ts's, so the selection and this check read the
 * same facts the same way: `readWorkFacts` is the selection's own gathering (dry-run.ts calls it too).
 */

import { strict, type Gql } from "../../db/linear-api.ts";
import { readBoard, readBranchPrs, readBranches, readClaims, readOpenPrs, type Config, type Fetch, type Runner } from "./facts.ts";
import { BACKLOG, IN_PROGRESS } from "./board.ts";
import { botLogin, scrubToken } from "./github.ts";
import { shownText } from "./guard.ts";
import { maskTokens } from "./text.ts";
import { SETTLED_STATE_TYPES, branchOfLabel, labelReasons, mentionsTicket, workReasons, type BranchPrs, type ClaimsRead, type Facts, type Rules, type Ticket } from "./select.ts";

/** What the "nobody's work" reads need: git, the hermetic fetch, the runner's brain key and its optional GitHub read token. */
export type WorkReadDeps = { run: Runner; fetch: Fetch; brainKey: string | null; githubToken: string | null };

/**
 * The "nobody's work" facts for `tickets`: this repo's and the main checkout's branches, the main checkout's worktrees,
 * each ticket's claims, the PRs of every branch a ticket's branch, worktree or claim names, and the open PRs. A
 * branch's PRs are looked up only once claims can be read, since a run takes nothing before then and each lookup
 * spends GitHub's limit; open PRs only when there are tickets to check. `claimsNote` says why claims couldn't be read.
 */
export async function readWorkFacts(cfg: Config, deps: WorkReadDeps, tickets: string[], alsoBranches: string[] = []): Promise<{ facts: Facts; claimsNote: string | null }> {
  const { branches, worktrees } = await readBranches(deps.run, cfg);
  const claimsRead = await readClaims(deps.fetch, cfg, deps.brainKey, tickets);
  const lookups = new Set<string>();
  if (!("unreadable" in claimsRead)) {
    for (const b of alsoBranches) lookups.add(b);
    for (const id of tickets) {
      for (const b of branches) if (mentionsTicket(b.name, id)) lookups.add(b.name);
      for (const w of worktrees) if (w.branch && (mentionsTicket(w.branch, id) || mentionsTicket(w.path, id))) lookups.add(w.branch);
      const read = claimsRead.get(id);
      if (!read || "unreadable" in read) continue;
      for (const c of read.claims) {
        const b = c.state === "released" || c.piece ? null : branchOfLabel(c.label, id);
        if (b) lookups.add(b);
      }
    }
  }
  const prs = new Map<string, BranchPrs | null>();
  for (const b of lookups) prs.set(b, await readBranchPrs(deps.fetch, cfg, deps.githubToken, b));
  const openPrs = tickets.length ? await readOpenPrs(deps.fetch, cfg, deps.githubToken) : [];
  const facts: Facts = {
    branches,
    worktrees,
    openPrs,
    trustedAuthors: [cfg.repo.split("/")[0], ...(cfg.githubAppSlug ? [botLogin(cfg.githubAppSlug)] : [])],
    claims: (id) => ("unreadable" in claimsRead ? { unreadable: claimsRead.unreadable } : (claimsRead.get(id) ?? { unreadable: "not read" })),
    prsOfBranch: (b) => (prs.has(b) ? (prs.get(b) ?? null) : undefined),
  };
  return { facts, claimsNote: "unreadable" in claimsRead ? claimsRead.unreadable : null };
}

/** The ticket's text as the run's brief carried it. */
export type Briefed = { identifier: string; title: string; description: string };

/**
 * Where the runner left the ticket: In Progress once its move landed, or `unknown` when the move failed (live.ts). A
 * failed move may still have landed, its reply lost, so `unknown` takes the ticket in In Progress or in Backlog.
 */
export type LeftIn = typeof IN_PROGRESS.name | "unknown";
const LEFT_IN: Record<LeftIn, { name: string; type: string }[]> = { [IN_PROGRESS.name]: [IN_PROGRESS], unknown: [IN_PROGRESS, BACKLOG] };

/**
 * The run's own work, which "nobody's work" leaves out: its claim, its branch as the runner pushes it (at the gated
 * commit), and the draft PR the App opened from that branch since the run began (`since`, the record's `startedAt`).
 * An owed publish runs the reads again before it retries, after its push or its PR may have landed; without this it
 * would find its own branch or PR and hand itself over.
 */
export type OwnWork = { claimId: string; branch: string; head: string; bot: string | null; since: string };

/**
 * The facts with the run's own work taken out (OwnWork): its claim, by id; its branch, and a worktree on it, only while
 * at the gated commit (anywhere else, someone or something else moved it); and an open PR from that branch, only if the
 * App opened it. Everything else counts as the selection counts it.
 */
export function withoutOwnWork(facts: Facts, own: OwnWork): Facts {
  const bot = own.bot?.toLowerCase() ?? null;
  return {
    ...facts,
    branches: facts.branches.filter((b) => !(b.name === own.branch && b.sha === own.head)),
    // A worktree the maintainer checked out on the run's branch to read the draft holds nothing new while at the gated commit.
    worktrees: facts.worktrees.filter((w) => !(w.branch === own.branch && w.sha === own.head)),
    openPrs: facts.openPrs.filter((p) => !(p.head === own.branch && bot !== null && p.author.toLowerCase() === bot)),
    claims: (id) => {
      const read: ClaimsRead = facts.claims(id);
      return "unreadable" in read ? read : { ...read, claims: read.claims.filter((c) => c.id !== own.claimId) };
    },
  };
}

/** The input the reasons are judged on: the ticket as the brief carried it and as it reads now, and the run's own work. */
export type ReasonInput = { briefed: Briefed; leftIn: LeftIn; own: OwnWork; row: Ticket | null; fresh: { title: string; description: string } | null; rules: Rules; facts: Facts };

/** The off-the-board reason: the ticket is unlabelled, or out of the initiative (a closed one is said `closed` instead). */
const offBoard = (id: string): string => `${id} is no longer on the board: unlabelled, closed, or moved out of the initiative`;

/** The reasons the ticket itself gives, from the board row and its text read again; the row is on the board. */
export function ticketReasons(input: Omit<ReasonInput, "own" | "facts"> & { row: Ticket }): string[] {
  const { briefed, row } = input;
  const out: string[] = [];
  const states = LEFT_IN[input.leftIn];
  if (!states.some((st) => row.stateName === st.name && row.stateType === st.type)) out.push(`it is in ${row.stateName} (${row.stateType}), not ${states.map((st) => st.name).join(" or ")}, where the runner left it`);
  // The label's own checks, as the selection makes them: still labelled, not handed back, its history whole, and no add
  // by anyone but the maintainer or edit of the text since the label's last add.
  out.push(...labelReasons(row, input.rules));
  if (row.assigneeId) out.push("it was assigned to someone");
  if (row.delegateId) out.push("it was delegated to an agent");
  if (!row.blockersComplete) out.push("it has more relations than the runner reads, so an open blocker could be among the rest");
  const open = row.blockers.filter((b) => !SETTLED_STATE_TYPES.includes(b.stateType));
  if (open.length) out.push(`it is blocked by ${open.map((b) => b.identifier).join(", ")}`);
  // The text itself, compared whole: Linear's history may fold or miss an edit, the text can't.
  if (input.fresh === null) out.push("its title and description couldn't be read again");
  else {
    if (input.fresh.title !== briefed.title) out.push("its title is not the one the brief carried");
    if (input.fresh.description !== briefed.description) out.push("its description is not the one the brief carried");
  }
  return out;
}

/**
 * The reasons its work gives: "nobody's work" counting none of the run's own, and the run's own PR merged or closed.
 * That PR is the one the App opened from the run's branch since the run began: a person's act on it (closing it,
 * merging it, whatever they pushed onto it) stops a retry from opening another. An earlier run's PR from the same
 * branch name, opened before this run, is not this run's.
 */
export function workReasonsFor(identifier: string, facts: Facts, own: OwnWork): string[] {
  const out = workReasons(identifier, withoutOwnWork(facts, own)).map((r) => `not nobody's work: ${r}`);
  const bot = own.bot?.toLowerCase() ?? null;
  const since = Date.parse(own.since);
  const ended = facts.prsOfBranch(own.branch)?.ended ?? [];
  // An opening time that can't be read, or a run start that can't, counts the App's PR as this run's: it errs to a person.
  const mine = ended.filter((p) => bot !== null && p.author.toLowerCase() === bot && (!Number.isFinite(since) || !Number.isFinite(Date.parse(p.createdAt)) || Date.parse(p.createdAt) >= since));
  if (mine.length) out.push(`the App's PR for this run, from ${own.branch}, was merged or closed`);
  return out;
}

/** Every reason the run must not publish, from the fresh reads; none means publish. Pure, so the self-check covers each offline. */
export function prePublishReasons(input: ReasonInput): string[] {
  if (input.row === null) return [offBoard(input.briefed.identifier)];
  return [...ticketReasons({ ...input, row: input.row }), ...workReasonsFor(input.briefed.identifier, input.facts, input.own)];
}

/** At most this many reasons are said, each at most REASON_CAP characters: their text holds other people's (claim labels, branch names). */
export const REASONS_SAID = 6;
export const REASON_CAP = 240;

/**
 * The reasons as one line safe to keep and pass on: tokens masked (a claim label can hold one), characters that don't
 * show shown as escapes, each reason capped, and only the first REASONS_SAID said, with a count of the rest. Its text
 * is still third-party (other agents' claim labels, branch names), so it is for the run's record, not a Linear comment.
 */
export function sayReasons(reasons: string[]): string {
  const said = reasons.slice(0, REASONS_SAID).map((r) => shownText(scrubToken(maskTokens(r), null), REASON_CAP));
  const more = reasons.length - said.length;
  return `${said.join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
}

/** The ticket's title, description and state, read fresh by its identifier. */
const ISSUE_TEXT_QUERY = `query($id: String!) { issue(id: $id) { identifier title description state { name type } } }`;
type IssueText = { issue: { identifier: string; title: string; description: string | null; state: { name: string; type: string } | null } | null };

/** What `prePublishCheck` reads with: the Linear client and the "nobody's work" readers. */
export type PrecheckDeps = WorkReadDeps & { gql: Gql; cfg: Config };

/**
 * The reads before a publish, as publish.ts's `precheck` takes them. The board and the ticket's text first: a ticket
 * found closed answers `closed` (the caller then releases the claim and leaves the ticket as the person left it), and
 * any other reason the ticket gives answers at once, with no read of its work. Only then the work, whose reasons
 * answer too. A reason found is `{ ok: false }`, which hands the ticket to a person; a read that fails throws, which
 * leaves the publish owed, unless the ticket is already off the board (a person's act whatever else the reads say).
 */
export async function prePublishCheck(input: { briefed: Briefed; leftIn: LeftIn; own: OwnWork }, deps: PrecheckDeps): Promise<{ ok: true } | { ok: false; reason: string; closed?: true }> {
  const id = input.briefed.identifier;
  const board = await readBoard(deps.gql, deps.cfg);
  const rules: Rules = { readyLabelId: board.readyLabelId, handedBackLabelId: board.handedBackLabelId, maintainerId: deps.cfg.maintainerLinearId };
  const row = board.tickets.find((t) => t.identifier === id) ?? null;
  let text: IssueText | null = null;
  try {
    text = await strict<IssueText>(deps.gql, ISSUE_TEXT_QUERY, { id });
  } catch (e) {
    // A ticket still on the board whose text can't be read is an outage: owed. Off the board (deleted, say), it is a reason.
    if (row !== null) throw e;
  }
  const issue = text?.issue && text.issue.identifier === id ? text.issue : null;
  if (issue?.state && SETTLED_STATE_TYPES.includes(issue.state.type)) return { ok: false, reason: sayReasons([`${id} was closed (${issue.state.name})`]), closed: true };
  if (row === null) return { ok: false, reason: sayReasons([offBoard(id)]) };
  const fresh = issue ? { title: issue.title, description: issue.description ?? "" } : null;
  const ticket = ticketReasons({ briefed: input.briefed, leftIn: input.leftIn, row, fresh, rules });
  if (ticket.length) return { ok: false, reason: sayReasons(ticket) };
  // The run's own branch is looked up by name, whatever its claim's label says, so the run's own PR is always seen.
  const { facts, claimsNote } = await readWorkFacts(deps.cfg, deps, [id], [input.own.branch]);
  // Claims that can't be read are the brain's outage, not someone's work: throw, so the publish is left owed, not handed over.
  const claims = facts.claims(id);
  if (claimsNote !== null || "unreadable" in claims) throw new Error(`the ticket's claims couldn't be read: ${claimsNote ?? ("unreadable" in claims ? claims.unreadable : "")}`);
  const work = workReasonsFor(id, facts, input.own);
  return work.length === 0 ? { ok: true } : { ok: false, reason: sayReasons(work) };
}
