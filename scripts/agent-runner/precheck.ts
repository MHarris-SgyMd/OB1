/**
 * precheck.ts — the reads before a publish (SMD-4087 cut 3b-2a; docs/agent-runner.md, "A run, step by step" step 8).
 * A run takes about an hour, and a person may act on its ticket meanwhile. So before the runner pushes, it reads the
 * ticket and its work again, as the selection read them:
 *
 *   - the ticket is still in the state the runner left it in (In Progress, or either In Progress or Backlog when the
 *     move's reply was lost), still approved (an approval the runner counts, matching its text: SMD-5000 PR 2a, the
 *     run's own record aside) and not handed back, unassigned and undelegated, with no open blocker, and its title and
 *     description are the text the brief carried;
 *   - no PR from the run's branch opened since the run began was merged or closed, and "nobody's work" (CLAUDE.md
 *     step 1) holds, counting none of the run's own work (its claim, its branch and a worktree on it at the gated
 *     commit, the App's open PR from it).
 *
 * A rework round's step 8 (SMD-5327 PR 2b, `preRoundPushCheck`) reads the same, its own work exact: the published
 * run's claim, its PR at the head the round started from, and its branch at that head (`RoundWork`).
 *
 * A ticket found closed, deleted or archived answers `closed`; any other reason hands the ticket to a person
 * (publish.ts `precheck`). A read that fails leaves the publish owed, to be tried again, and so do claims that can't be
 * read, which are the brain's outage, not someone's work; only Linear's "not found" for a ticket off the board is an
 * answer. The readers are facts.ts's and the rules select.ts's, so the selection and this check read the same facts
 * the same way: `readWorkFacts` is the selection's own gathering (dry-run.ts calls it too).
 */

import { basename, dirname } from "node:path";
import { strict, type Gql } from "../../db/linear-api.ts";
import { readApprovalFacts } from "./approvals.ts";
import { readBoard, readBranchPrs, readBranches, readClaims, readOpenPrs, readReworkBoard, type Config, type Fetch, type Runner } from "./facts.ts";
import { BACKLOG, IN_PROGRESS, entityNotFound } from "./board.ts";
import { botLogin, scrubToken, type PrReads } from "./github.ts";
import { shownText } from "./guard.ts";
import { maskTokens } from "./text.ts";
import { labelProof, lastAddOf, lastAddWrittenOf, pairOrderReasons, reworkBoardReasons } from "./rework.ts";
import { HIDDEN_TEXT, RUN_RECORDS_LIMIT, SETTLED_STATE_TYPES, approvalVerdict, branchOfLabel, handedBackReasons, mentionsTicket, workReasons, type BranchPrs, type ClaimsRead, type Facts, type Rules, type Ticket } from "./select.ts";

/** What the "nobody's work" reads need: git, the hermetic fetch, the runner's brain key and its optional GitHub read token. */
export type WorkReadDeps = { run: Runner; fetch: Fetch; brainKey: string | null; githubToken: string | null };

/**
 * The branches whose PRs "nobody's work" looks up for `tickets`, once their claims can be read: `alsoBranches`, each
 * branch or worktree that names a ticket (a worktree by its branch or its path), and the branch an unreleased
 * whole-ticket claim's label names. The dry run's rework reads (SMD-5325) look up their tickets' so too.
 */
export function branchLookups(tickets: string[], facts: Pick<Facts, "branches" | "worktrees" | "claims">, alsoBranches: string[] = []): Set<string> {
  const lookups = new Set<string>(alsoBranches);
  for (const id of tickets) {
    for (const b of facts.branches) if (mentionsTicket(b.name, id)) lookups.add(b.name);
    for (const w of facts.worktrees) if (w.branch && (mentionsTicket(w.branch, id) || mentionsTicket(w.path, id))) lookups.add(w.branch);
    const read = facts.claims(id);
    if ("unreadable" in read) continue;
    for (const c of read.claims) {
      const b = c.state === "released" || c.piece ? null : branchOfLabel(c.label, id);
      if (b) lookups.add(b);
    }
  }
  return lookups;
}

/**
 * The "nobody's work" facts for `tickets`: this repo's and the main checkout's branches, the main checkout's worktrees,
 * each ticket's claims, the PRs of every branch a ticket's branch, worktree or claim names, and the open PRs. A
 * branch's PRs are looked up only once claims can be read, since a run takes nothing before then and each lookup
 * spends GitHub's limit; open PRs only when there are tickets to check. `claimsNote` says why claims couldn't be read.
 */
export async function readWorkFacts(cfg: Config, deps: WorkReadDeps, tickets: string[], alsoBranches: string[] = []): Promise<{ facts: Facts; claimsNote: string | null }> {
  const { branches, worktrees } = await readBranches(deps.run, cfg);
  const claimsRead = await readClaims(deps.fetch, cfg, deps.brainKey, tickets);
  const lookups = "unreadable" in claimsRead ? new Set<string>() : branchLookups(tickets, { branches, worktrees, claims: (id) => claimsRead.get(id) ?? { unreadable: "not read" } }, alsoBranches);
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
 * would find its own branch or PR and hand itself over. `dir` is the run's directory (record.ts `runDir`): the
 * approval check reads the records beside it, its own aside, since a run is no reason to approve its ticket again.
 */
export type OwnWork = { claimId: string; branch: string; head: string; bot: string | null; since: string; dir: string };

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
    // A worktree the maintainer checked out on the run's branch to read the draft holds nothing new while at the gated
    // commit.
    worktrees: facts.worktrees.filter((w) => !(w.branch === own.branch && w.sha === own.head)),
    openPrs: facts.openPrs.filter((p) => !(p.head === own.branch && bot !== null && p.author.toLowerCase() === bot)),
    claims: claimsWithout(facts, own.claimId),
  };
}

/** The facts' claims with one claim, by its id, left out; claims that couldn't be read stay so. */
const claimsWithout = (facts: Facts, claimId: string) => (id: string): ClaimsRead => {
  const read: ClaimsRead = facts.claims(id);
  return "unreadable" in read ? read : { ...read, claims: read.claims.filter((c) => c.id !== claimId) };
};

export const MORE_RELATIONS = "it has more relations than the runner reads, so an open blocker could be among the rest";
export const NOT_READ_AGAIN = "its title and description couldn't be read again";
/**
 * Whether a reason is the runner's own limit or a read it couldn't complete, not anyone's act on the ticket: the text
 * not read again, the history past what is read or holding a time that can't be read (the runner's own move to In
 * Progress can push a full page over), and a claim list cut at its limit. More relations than the runner reads is an
 * act: selection refuses such a ticket, so they were added during the run.
 */
export function readLimit(reason: string): boolean {
  return reason === NOT_READ_AGAIN || reason.startsWith(RUN_RECORDS_LIMIT) || reason.startsWith("not nobody's work: its claim list was cut at");
}

/** The off-the-board reason: the ticket is out of the initiative (a closed, deleted or archived one is said `closed` instead). */
const offBoard = (id: string): string => `${id} is no longer on the board: moved out of the initiative, or to another team`;

/** The reasons the ticket itself gives, from the board row and its text as the brief carried it and as it reads now. */
export function ticketReasons(input: { briefed: Briefed; leftIn: LeftIn; row: Ticket; fresh: { title: string; description: string } | null; rules: Rules; approved: string[] }): string[] {
  const { briefed, row } = input;
  const out: string[] = [];
  const states = LEFT_IN[input.leftIn];
  if (!states.some((st) => row.stateName === st.name && row.stateType === st.type)) out.push(`it is in ${row.stateName} (${row.stateType}), not ${states.map((st) => st.name).join(" or ")}, where the runner left it`);
  // The hand-back and approval checks, as the selection makes them (SMD-5000 PR 2a): not handed back, and an approval
  // the runner counts still matching the text, the run's own record aside.
  out.push(...handedBackReasons(row, input.rules), ...input.approved);
  if (row.assigneeId) out.push("it was assigned to someone");
  if (row.delegateId) out.push("it was delegated to an agent");
  if (!row.blockersComplete) out.push(MORE_RELATIONS);
  const open = row.blockers.filter((b) => !SETTLED_STATE_TYPES.includes(b.stateType));
  if (open.length) out.push(`it is blocked by ${open.map((b) => b.identifier).join(", ")}`);
  out.push(...textReasons(briefed, input.fresh));
  return out;
}

/** The text itself, compared whole: Linear's history may fold or miss an edit, the text can't. */
function textReasons(briefed: Briefed, fresh: { title: string; description: string } | null): string[] {
  if (fresh === null) return [NOT_READ_AGAIN];
  const out: string[] = [];
  if (fresh.title !== briefed.title) out.push("its title is not the one the brief carried");
  if (fresh.description !== briefed.description) out.push("its description is not the one the brief carried");
  return out;
}

/**
 * The reasons its work gives: a PR from the run's branch opened since the run began that merged or closed (the App's
 * own, or one a person opened from the branch: either is a person's act on this run's work, whatever was pushed onto it,
 * and a retry must not open another), then "nobody's work" counting none of the run's own. An earlier run's PR from
 * the same branch name, opened before this run, is not this run's.
 */
export function workReasonsFor(identifier: string, facts: Facts, own: OwnWork): string[] {
  const out: string[] = [];
  // The decisive reason goes first, so the reasons' cap never hides it.
  if (endedSince(facts, own.branch, own.since)) out.push(`a PR from the run's branch ${own.branch}, opened since the run began, was merged or closed`);
  out.push(...workReasons(identifier, withoutOwnWork(facts, own)).map((r) => `not nobody's work: ${r}`));
  return out;
}

/**
 * Whether a PR from `branch` opened since `since`, by the App or anyone, merged or closed: a person acted on the run's
 * (or the round's) work. An opening time that can't be read, or a start that can't, counts it: it errs to a person.
 */
function endedSince(facts: Facts, branch: string, since: string): boolean {
  const from = Date.parse(since);
  const ended = facts.prsOfBranch(branch)?.ended ?? [];
  return ended.some((p) => !Number.isFinite(from) || !Number.isFinite(Date.parse(p.createdAt)) || Date.parse(p.createdAt) >= from);
}

/** Every code point that doesn't show, globally: taken out before masking, so one inside a token can't keep it whole. */
const HIDDEN_ALL = new RegExp(HIDDEN_TEXT.source, "gu");

/**
 * Secrets' shapes masked in text other people wrote: the hidden code points taken out first (a zero-width space inside
 * a token would hide it from the patterns), then a claim token (`wc_`), GitHub's tokens, a Linear key, an Anthropic
 * key, a URL's credentials (all of its user part, an `@` in a password included), and any run of 48 or more hex digits
 * whatever is beside it (a brain key is 64; a commit id is 40, and is left).
 */
function maskSecrets(text: string): string {
  const plain = text.replace(/\s+/g, " ").replace(HIDDEN_ALL, "");
  return scrubToken(maskTokens(plain), null)
    .replace(/lin_(?:api|oauth)_[A-Za-z0-9]{8,}/g, "lin_…")
    .replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, "sk-ant-…")
    .replace(/(\/\/)[^\s/]*@/g, "$1…@")
    .replace(/(?<![0-9a-fA-F])[0-9a-fA-F]{48,}(?![0-9a-fA-F])/g, "…");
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
  const unique = [...new Set(reasons)];
  const said = unique.slice(0, REASONS_SAID).map((r) => shownText(maskSecrets(r), REASON_CAP));
  const more = unique.length - said.length;
  return `${said.join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
}

export { entityNotFound } from "./board.ts";

/** The ticket's title, description and state, read fresh by its identifier. */
const ISSUE_TEXT_QUERY = `query($id: String!) { issue(id: $id) { identifier title description trashed archivedAt state { name type } } }`;
type IssueText = { issue: { identifier: string; title: string; description: string | null; trashed?: boolean | null; archivedAt?: string | null; state: { name: string; type: string } | null } | null };

/**
 * The check's answer: clean, or a reason, said `closed` for a ticket closed, deleted or archived, and `acted` when a
 * person or another holder acted on the ticket or its work since the run began (the ticket moved, assigned, delegated,
 * blocked, relabelled or edited; another claim, branch or PR on its work). A reason that is only the runner's own limit
 * or a read it couldn't complete is neither.
 */
export type PrecheckAnswer = { ok: true } | { ok: false; reason: string; closed?: true; acted?: true };

/**
 * A rework round's step 8 answers as a first run's (`PrecheckAnswer`), or `again`: agent-rework was added again while
 * the round worked, and neither the ticket nor its work, PR or reviews give another reason that is someone's act
 * (SMD-5327 PR 2b review pass 2, the maintainer's call, option a; review pass 3: the work is read for it too). The
 * maintainer's new add asks for a round on the newer feedback, so it is no hand-over and never `acted`. The caller
 * (round-push.ts `roundPush`, SMD-5327 PR 2c-3a, which PR 2d's `live-run --rework` calls) ends the round before its
 * push, as a round that ends for an environment reason ends (docs/agent-runner.md, "What a round leaves"): it releases
 * nothing, moves nothing, keeps agent-rework and stamps nothing, the reason kept in the round's record, so a later tick
 * takes a fresh round, which reads the feedback again. A re-add beside any other reason that is someone's act (the pair's label moved, the ticket
 * assigned or edited; another branch, claim or PR on the work, the PR's head moved, the PR merged or closed, a review
 * requesting changes) is `acted`, as that reason alone would be; beside a read limit alone it is still `again`.
 */
export type RoundPrecheckAnswer = PrecheckAnswer | { ok: false; reason: string; again: true };

/** What `prePublishCheck` reads with: the Linear client and the "nobody's work" readers. */
export type PrecheckDeps = WorkReadDeps & { gql: Gql; cfg: Config };

/**
 * The reads before a publish, as publish.ts's `precheck` takes them. The board and the ticket's text first: a ticket
 * found closed, deleted or archived answers `closed` (the caller then releases the claim and leaves the ticket as the
 * person left it), and a reason the ticket gives that is someone's act answers at once (`acted`), with no read of its
 * work. Only then the work, whose reasons answer too, with any read limit the ticket gave. A reason found is
 * `{ ok: false }`, which hands the ticket to a person; a read that fails throws, which leaves the publish owed, save
 * Linear's "not found" for a ticket off the board (it was deleted).
 */
export async function prePublishCheck(input: { briefed: Briefed; leftIn: LeftIn; own: OwnWork }, deps: PrecheckDeps): Promise<PrecheckAnswer> {
  const id = input.briefed.identifier;
  // The approvals first: ones that can't be read are the brain's outage, not someone's act, so the publish is left owed.
  // The run's own record is left out of the last runs (OwnWork `dir`: runs/<run> under the state).
  const approvals = await readApprovalFacts(deps.fetch, deps.cfg, deps.brainKey, dirname(dirname(input.own.dir)), basename(input.own.dir));
  if ("unreadable" in approvals.read) throw new Error(`the ticket's approvals couldn't be read: ${approvals.read.unreadable}`);
  const board = await readBoard(deps.gql, deps.cfg, [id]);
  const rules: Rules = { handedBackLabelId: board.handedBackLabelId };
  const row = board.tickets.find((t) => t.identifier === id) ?? null;
  const text = await ticketText(id, row !== null, deps);
  if ("answer" in text) return text.answer;
  if (row === null) return { ok: false, reason: sayReasons([offBoard(id)]), acted: true };
  const ticket = ticketReasons({ briefed: input.briefed, leftIn: input.leftIn, row, fresh: text.fresh, rules, approved: approvalVerdict(row, approvals).reasons });
  // A reason that is someone's act answers at once. One that is only a limit of the runner's reads the work as well,
  // since another holder's claim there is an act the limit mustn't hide.
  if (ticket.some((r) => !readLimit(r))) return { ok: false, reason: sayReasons(ticket), acted: true };
  // The run's own branch is looked up by name, whatever its claim's label says, so the run's own PR is always seen.
  const facts = await readableWork(id, input.own.branch, deps);
  return answerOf(ticket, workReasonsFor(id, facts, input.own));
}

/**
 * The ticket's text read fresh, or the answer it gives at once: closed, deleted or archived. A text read that fails is
 * an outage, so the step is left owed (it throws): a closed ticket is off the board too, and only its state, read again
 * later, tells it from an unlabelled one. Only Linear's own "not found" for a ticket off the board (`onBoard` false) is
 * an answer: the ticket was deleted, which is as final as closed. Its claim is released and nothing on Linear touched
 * (there is nothing to move).
 */
async function ticketText(id: string, onBoard: boolean, deps: PrecheckDeps): Promise<{ answer: PrecheckAnswer } | { fresh: { title: string; description: string } | null }> {
  let text: IssueText | null = null;
  try {
    text = await strict<IssueText>(deps.gql, ISSUE_TEXT_QUERY, { id });
  } catch (e) {
    if (onBoard || !entityNotFound((e as Error)?.message ?? "")) throw e;
    return { answer: { ok: false, reason: sayReasons([`${id} was deleted`]), closed: true } };
  }
  const issue = text?.issue && text.issue.identifier === id ? text.issue : null;
  if (issue?.state && SETTLED_STATE_TYPES.includes(issue.state.type)) return { answer: { ok: false, reason: sayReasons([`${id} was closed (${issue.state.name})`]), closed: true } };
  // Linear keeps a deleted issue in its trash for 30 days, answering it with its old state, and an archived one the same:
  // either is as final as closed (db/sync-linear.ts reads `trashed` alike).
  if (issue?.trashed === true) return { answer: { ok: false, reason: sayReasons([`${id} was deleted`]), closed: true } };
  if (issue?.archivedAt) return { answer: { ok: false, reason: sayReasons([`${id} was archived`]), closed: true } };
  return { fresh: issue ? { title: issue.title, description: issue.description ?? "" } : null };
}

/**
 * The work facts for one ticket, its run's branch looked up by name, once its claims can be read. Claims that can't be
 * read are the brain's outage, not someone's work: it throws, so the step is left owed, not handed over.
 */
async function readableWork(id: string, branch: string, deps: WorkReadDeps & { cfg: Config }): Promise<Facts> {
  const { facts, claimsNote } = await readWorkFacts(deps.cfg, deps, [id], [branch]);
  const claims = facts.claims(id);
  if (claimsNote !== null || "unreadable" in claims) throw new Error(`the ticket's claims couldn't be read: ${claimsNote ?? ("unreadable" in claims ? claims.unreadable : "")}`);
  return facts;
}

/** The check's answer from the ticket's reasons and its work's: clean, or every reason, `acted` when a reason of its work is someone's act. */
function answerOf(ticket: string[], work: string[]): PrecheckAnswer {
  const all = [...ticket, ...work];
  if (all.length === 0) return { ok: true };
  return { ok: false, reason: sayReasons(all), ...(work.some((r) => !readLimit(r)) ? { acted: true as const } : {}) };
}

/**
 * A rework round's own work (SMD-5327 PR 2b; docs/agent-runner.md, "Responding to review", "Before the push"): the
 * published run's claim, its PR (open, the App's, from the run's branch, at the head the round started from), and its
 * branch while at that head. Exact, not timed: the PR predates the round, so the first run's "opened since the run
 * began" (`workReasonsFor`) would never find it. `since` is when the round began (its record's `startedAt`): a PR from
 * the run's branch opened since then that merged or closed is a person's act on the round's work, as for a first run.
 *
 * Own work is accepted only at `startHead`, so step 8 must never run again once the round's push may have landed: its
 * own push would move the branch and the PR off that head and read as someone's. Step 0's settling of a push not known
 * to have landed covers that path (SMD-5327 PR 2a), never a second step 8.
 */
export type RoundWork = { claimId: string; branch: string; pr: number; startHead: string; bot: string | null; since: string };

/** The label besides agent-rework a round was taken with: agent-ready as the publish left it, or step 0's relabel for a CI failure (agent-handed-back on, agent-ready off). */
export type RoundPair = "ready" | "handed-back";

/**
 * The labels a round was taken with (`pair`), and when, as the round was taken, agent-rework was last added
 * (`reworkAt`, rework.ts `labelProof`'s `lastAdd`) and the pair's label was (`pairAt`, rework.ts `lastAddOf`), in ms
 * (`roundLabelsOf` reads them from the row the round was taken by). Either added again since (agent-rework re-added
 * mid-round, the pair's label taken off and put back) is the maintainer's new act, which step 8 reads as a reason.
 * Linear can update a history entry after it writes it, so a re-add can land in an add's own entry, its `createdAt`
 * kept: `reworkWrittenAt` and `pairWrittenAt` are the latest write of the label's add entries (rework.ts
 * `lastAddWrittenOf`, every add entry at or after the last add's time; review pass 4), and one that moved since reads as
 * an add again too, erring toward stopping the push (SMD-5327 PR 2b review pass 2).
 */
export type RoundLabels = { pair: RoundPair; reworkAt: number; pairAt: number; reworkWrittenAt: number; pairWrittenAt: number };

/** The labels' ids and the maintainer's Linear id, which a round's ticket checks read by. */
export type RoundLabelIds = { reworkLabelId: string; readyLabelId: string; handedBackLabelId: string; maintainerId: string };

const labelWords = (l: RoundPair): string => (l === "ready" ? "agent-ready, no agent-handed-back" : "agent-handed-back, no agent-ready");
const pairName = (l: RoundPair): string => (l === "ready" ? "agent-ready" : "agent-handed-back");

/**
 * The labels a round is taken with, read from the ticket's row as the round is taken (`RoundLabels`): null when
 * agent-rework's proof stops before its last add, or the pair's label has no add the history shows, and then the rule
 * that takes the round has given its reason already.
 */
export function roundLabelsOf(row: Ticket, pair: RoundPair, ids: RoundLabelIds): RoundLabels | null {
  const reworkAt = labelProof(row, ids.reworkLabelId, "agent-rework", ids.maintainerId).lastAdd;
  const pairId = pair === "ready" ? ids.readyLabelId : ids.handedBackLabelId;
  const pairAt = lastAddOf(row, pairId);
  const reworkWrittenAt = lastAddWrittenOf(row, ids.reworkLabelId);
  const pairWrittenAt = lastAddWrittenOf(row, pairId);
  return reworkAt === null || pairAt === null || reworkWrittenAt === null || pairWrittenAt === null ? null : { pair, reworkAt, pairAt, reworkWrittenAt, pairWrittenAt };
}

/** The reason a round's step 8 gives for agent-rework added again while the round worked: alone, its answer is `again` (`RoundPrecheckAnswer`). */
export const REWORK_ADDED_AGAIN = "agent-rework was added again since the round was taken: the maintainer's new add asks for a round of its own";

/**
 * The reasons a round's ticket gives before its push (SMD-5327 PR 2b; docs, "Before the push"): In Progress, assigned and
 * delegated to no one, unblocked (rework.ts `reworkBoardReasons`); labelled agent-rework by the maintainer, its text not
 * edited since (rework.ts `labelProof`); labelled besides as when the round was taken (`labels.pair`), that label last
 * added before agent-rework was (rework.ts `pairOrderReasons`, the rule that took the round); neither label added
 * again since the round was taken (`labels`: its last add, or its add's entry written, moved; agent-rework's is
 * `REWORK_ADDED_AGAIN`); and its title and description the brief's own text.
 */
export function roundTicketReasons(input: { briefed: Briefed; labels: RoundLabels; row: Ticket; fresh: { title: string; description: string } | null; ids: RoundLabelIds }): string[] {
  const { row, ids, labels } = input;
  const out = [...reworkBoardReasons(row)];
  if (!row.labelIds.includes(ids.reworkLabelId)) out.push("not labelled agent-rework");
  const proof = labelProof(row, ids.reworkLabelId, "agent-rework", ids.maintainerId);
  out.push(...proof.reasons);
  const ready = row.labelIds.includes(ids.readyLabelId);
  const handed = row.labelIds.includes(ids.handedBackLabelId);
  const now: RoundPair | null = ready === handed ? null : ready ? "ready" : "handed-back";
  if (now !== labels.pair) out.push(`relabelled since the round was taken (${labelWords(labels.pair)}): it carries ${now === null ? (ready ? "both agent-ready and agent-handed-back" : "neither agent-ready nor agent-handed-back") : labelWords(now)} now`);
  else if (proof.lastAdd !== null) {
    // A proof that stopped early (its reasons say why) has nothing to order against, as in rework.ts.
    out.push(...pairOrderReasons(row, labels.pair, ids, proof.lastAdd));
    const at = roundLabelsOf(row, labels.pair, ids);
    if (at !== null && (at.reworkAt !== labels.reworkAt || at.reworkWrittenAt !== labels.reworkWrittenAt)) out.push(REWORK_ADDED_AGAIN);
    if (at !== null && (at.pairAt !== labels.pairAt || at.pairWrittenAt !== labels.pairWrittenAt)) out.push(`${pairName(labels.pair)} was taken off and added again since the round was taken`);
  }
  out.push(...textReasons(input.briefed, input.fresh));
  return out;
}

/** The facts with a round's own work taken out (RoundWork): its claim by id, its branch only at the head the round started from, and its PR by number, only the App's from that branch. Worktrees count as the rework rule counts them: any on the branch holds the ticket. */
export function withoutRoundWork(facts: Facts, own: RoundWork): Facts {
  const bot = own.bot?.toLowerCase() ?? null;
  return {
    ...facts,
    branches: facts.branches.filter((b) => !(b.name === own.branch && b.sha === own.startHead)),
    openPrs: facts.openPrs.filter((p) => !(p.number === own.pr && p.head === own.branch && bot !== null && p.author.toLowerCase() === bot)),
    claims: claimsWithout(facts, own.claimId),
  };
}

/** The reason a round's step 8 gives for its PR merged or closed: someone's act, which `preRoundPushCheck` answers at once and `roundWorkReasons` lists, and round-push.ts `roundPush` says when its read of the feedback finds it so (SMD-5327 PR 2c-3b). */
export const prEndedReason = (pr: number, state: "merged" | "closed"): string => `its PR #${pr} was ${state}`;

/**
 * The reasons a round's work gives before its push (SMD-5327 PR 2b): a PR from the run's branch opened since the round
 * began that merged or closed (as `workReasonsFor` reads a first run's; the published PR, opened before the round, is
 * never one, and its own state is the next reason); its PR, as GitHub answers it, still open and at the head the round
 * started from; its branch there and at that head; and "nobody's work" counting none of the round's own
 * (`withoutRoundWork`): any other claim, branch or PR on the work is a reason.
 */
export function roundWorkReasons(identifier: string, facts: Facts, own: RoundWork, pr: { state: "open" | "merged" | "closed"; head: string }): string[] {
  const out: string[] = [];
  // The decisive reason goes first, so the reasons' cap never hides it (review pass 1: the first run's rule, kept).
  if (endedSince(facts, own.branch, own.since)) out.push(`a PR from the run's branch ${own.branch}, opened since the round began, was merged or closed`);
  if (pr.state !== "open") out.push(prEndedReason(own.pr, pr.state));
  if (pr.head !== own.startHead) out.push(`its PR #${own.pr}'s head is ${pr.head.slice(0, 12)}, not ${own.startHead.slice(0, 12)} where the round started: someone pushed to its branch since`);
  const branch = facts.branches.filter((b) => b.name === own.branch);
  if (branch.length === 0) out.push(`its branch ${own.branch} is gone`);
  // The facts hold GitHub's branches and the main checkout's local ones alike, by name and commit alone (select.ts
  // `Branch`, probe-stamped), so which of the two moved can't be told: the reason names both places, and a local branch
  // of that name is no push (review pass 2).
  else {
    const off = branch.find((b) => b.sha !== own.startHead);
    if (off !== undefined) out.push(`a branch named ${own.branch}, on GitHub or in the main checkout, is at ${off.sha === null ? "a commit not read" : off.sha.slice(0, 12)}, not ${own.startHead.slice(0, 12)} where the round started`);
  }
  out.push(...workReasons(identifier, withoutRoundWork(facts, own)).map((r) => `not nobody's work: ${r}`));
  return out;
}

/**
 * What `preRoundPushCheck` reads with besides a publish's readers: the run's PR as GitHub answers it (github.ts
 * `prReads` `pr`), and who still requests changes on it (`prReads` `changesRequested`, the read step 0 makes: each
 * reviewer's latest verdict, the App's never counted; SMD-5327 PR 2b review pass 3).
 */
export type RoundPrecheckDeps = PrecheckDeps & Pick<PrReads, "changesRequested"> & { pr: (n: number, branch: string) => Promise<{ ok: true; state: "open" | "merged" | "closed"; head: string } | { ok: false; detail: string }> };

/** The reason a round's step 8 gives for reviewers still requesting changes on its PR: a hand-over, as step 0 reads it ("Reconciling open runs"). */
const changesRequestedReason = (pr: number, by: string[]): string => `a review requests changes on its PR #${pr} (${by.join(", ")}): the PR is handed over`;

/**
 * Step 8 for a rework round (SMD-5327 PR 2b; docs, "Before the push"), answered as `prePublishCheck` answers: the board
 * and the rework board (for the labels' ids and the ticket's row), the ticket's text (closed, deleted or archived is
 * `closed`), the ticket's reasons (`roundTicketReasons`; one that is someone's act answers at once), then its PR (merged
 * or closed answers at once, `acted`, its work and reviews unread: review passes 4 and 11), its work
 * (`roundWorkReasons`) and its reviews (a reviewer still requesting changes is a hand-over). agent-rework added
 * again answers `again` (`RoundPrecheckAnswer`) only when nothing else is found but read limits: the PR, and while it is
 * open the work and the reviews, are read for it too, so another person's act there (another branch, claim or PR on
 * the work, the PR's head moved, the PR merged or closed, a review requesting changes) is still handed over, `acted`
 * (SMD-5327 PR 2b review pass 3). A read that fails throws, as there: the rework label not found among them.
 *
 * The maintainer's feedback on the PR is not read again here (an item edited or withdrawn while the round worked), nor
 * an approval, nor the PR closed and reopened: the maintainer's calls of 2026-12-22 and 2026-12-29 have round-push.ts
 * `roundPush` read them, after this check and before the claim's renewal (SMD-5327 PR 2b review pass 1; PR 2c-3b).
 * Own work is exact at the start head (`RoundWork`), so this runs once, before the push, never after it: `roundPush`
 * tries it again only while it throws, so it never runs once the push may have landed.
 */
export async function preRoundPushCheck(input: { briefed: Briefed; labels: RoundLabels; own: RoundWork }, deps: RoundPrecheckDeps): Promise<RoundPrecheckAnswer> {
  const id = input.briefed.identifier;
  const board = await readBoard(deps.gql, deps.cfg);
  const rework = await readReworkBoard(deps.gql, deps.cfg, board.initiativeId);
  if (rework.reworkLabelId === null) throw new Error(rework.note ?? "the agent-rework label couldn't be read");
  const row = rework.tickets.find((t) => t.identifier === id) ?? null;
  const text = await ticketText(id, row !== null, deps);
  if ("answer" in text) return text.answer;
  if (row === null) return { ok: false, reason: sayReasons([`${id} is no longer labelled agent-rework on the board: the label taken off, or the ticket moved out of the initiative`]), acted: true };
  const ids: RoundLabelIds = { reworkLabelId: rework.reworkLabelId, readyLabelId: board.readyLabelId, handedBackLabelId: board.handedBackLabelId, maintainerId: deps.cfg.maintainerLinearId };
  const ticket = roundTicketReasons({ briefed: input.briefed, labels: input.labels, row, fresh: text.fresh, ids });
  // agent-rework added again, with no other reason the ticket gives but read limits, may end the round short with the
  // label kept (the maintainer's call, PR 2b review pass 2), but only once the work is read too: a person's act there is
  // still a hand-over (review pass 3).
  const again = ticket.includes(REWORK_ADDED_AGAIN) && ticket.every((r) => r === REWORK_ADDED_AGAIN || readLimit(r));
  if (!again && ticket.some((r) => !readLimit(r))) return { ok: false, reason: sayReasons(ticket), acted: true };
  const pr = await deps.pr(input.own.pr, input.own.branch);
  if (!pr.ok) throw new Error(`its PR #${input.own.pr} couldn't be read: ${pr.detail}`);
  // A PR merged or closed decides the answer, `acted`, a re-add beside it too: it answers at once, so no failing read
  // of its reviews (review pass 4) or of the work, its claims among them (review pass 11), can delay that answer.
  if (pr.state !== "open") return { ok: false, reason: sayReasons([...ticket, prEndedReason(input.own.pr, pr.state)]), acted: true };
  const facts = await readableWork(id, input.own.branch, deps);
  // Step 0 hands a PR over to a reviewer still requesting changes, and step 8 is the round's last read before its push
  // (review pass 3). A read that fails leaves the step to try again.
  const reviews = await deps.changesRequested(input.own.pr);
  if (!reviews.ok) throw new Error(`its PR #${input.own.pr}'s reviews couldn't be read: ${reviews.detail}`);
  const work = [...roundWorkReasons(id, facts, input.own, pr), ...(reviews.by.length ? [changesRequestedReason(input.own.pr, reviews.by)] : [])];
  if (again) return { ok: false, reason: sayReasons([...ticket, ...work]), ...(work.some((r) => !readLimit(r)) ? { acted: true as const } : { again: true as const }) };
  return answerOf(ticket, work);
}
