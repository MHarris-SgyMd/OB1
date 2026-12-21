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
 * A ticket found closed, deleted or archived answers `closed`; any other reason hands the ticket to a person
 * (publish.ts `precheck`). A read that fails leaves the publish owed, to be tried again, and so do claims that can't be
 * read, which are the brain's outage, not someone's work; only Linear's "not found" for a ticket off the board is an
 * answer. The readers are facts.ts's and the rules select.ts's, so the selection and this check read the same facts
 * the same way: `readWorkFacts` is the selection's own gathering (dry-run.ts calls it too).
 */

import { basename, dirname } from "node:path";
import { strict, type Gql } from "../../db/linear-api.ts";
import { readApprovalFacts } from "./approvals.ts";
import { readBoard, readBranchPrs, readBranches, readClaims, readOpenPrs, type Config, type Fetch, type Runner } from "./facts.ts";
import { BACKLOG, IN_PROGRESS, entityNotFound } from "./board.ts";
import { botLogin, scrubToken } from "./github.ts";
import { shownText } from "./guard.ts";
import { maskTokens } from "./text.ts";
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
    claims: (id) => {
      const read: ClaimsRead = facts.claims(id);
      return "unreadable" in read ? read : { ...read, claims: read.claims.filter((c) => c.id !== own.claimId) };
    },
  };
}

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
  // The text itself, compared whole: Linear's history may fold or miss an edit, the text can't.
  if (input.fresh === null) out.push(NOT_READ_AGAIN);
  else {
    if (input.fresh.title !== briefed.title) out.push("its title is not the one the brief carried");
    if (input.fresh.description !== briefed.description) out.push("its description is not the one the brief carried");
  }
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
  const since = Date.parse(own.since);
  const ended = facts.prsOfBranch(own.branch)?.ended ?? [];
  // A PR from the run's branch opened since the run began, by the App or anyone, that merged or closed: a person acted on
  // this run's work. An opening time that can't be read, or a run start that can't, counts it: it errs to a person. The
  // decisive reason goes first, so the reasons' cap never hides it.
  const acted = ended.filter((p) => !Number.isFinite(since) || !Number.isFinite(Date.parse(p.createdAt)) || Date.parse(p.createdAt) >= since);
  if (acted.length) out.push(`a PR from the run's branch ${own.branch}, opened since the run began, was merged or closed`);
  out.push(...workReasons(identifier, withoutOwnWork(facts, own)).map((r) => `not nobody's work: ${r}`));
  return out;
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
  let text: IssueText | null = null;
  try {
    text = await strict<IssueText>(deps.gql, ISSUE_TEXT_QUERY, { id });
  } catch (e) {
    // A text read that fails is an outage, so the publish is left owed: a closed ticket is off the board too, and only
    // its state, read again later, tells it from an unlabelled one. Only Linear's own "not found" for a ticket off the
    // board is an answer: the ticket was deleted, which is as final as closed. Its claim is released and nothing on
    // Linear touched (there is nothing to move).
    if (row !== null || !entityNotFound((e as Error)?.message ?? "")) throw e;
    return { ok: false, reason: sayReasons([`${id} was deleted`]), closed: true };
  }
  const issue = text?.issue && text.issue.identifier === id ? text.issue : null;
  if (issue?.state && SETTLED_STATE_TYPES.includes(issue.state.type)) return { ok: false, reason: sayReasons([`${id} was closed (${issue.state.name})`]), closed: true };
  // Linear keeps a deleted issue in its trash for 30 days, answering it with its old state, and an archived one the same:
  // either is as final as closed (db/sync-linear.ts reads `trashed` alike).
  if (issue?.trashed === true) return { ok: false, reason: sayReasons([`${id} was deleted`]), closed: true };
  if (issue?.archivedAt) return { ok: false, reason: sayReasons([`${id} was archived`]), closed: true };
  if (row === null) return { ok: false, reason: sayReasons([offBoard(id)]), acted: true };
  const fresh = issue ? { title: issue.title, description: issue.description ?? "" } : null;
  const ticket = ticketReasons({ briefed: input.briefed, leftIn: input.leftIn, row, fresh, rules, approved: approvalVerdict(row, approvals).reasons });
  // A reason that is someone's act answers at once. One that is only a limit of the runner's reads the work as well,
  // since another holder's claim there is an act the limit mustn't hide.
  if (ticket.some((r) => !readLimit(r))) return { ok: false, reason: sayReasons(ticket), acted: true };
  // The run's own branch is looked up by name, whatever its claim's label says, so the run's own PR is always seen.
  const { facts, claimsNote } = await readWorkFacts(deps.cfg, deps, [id], [input.own.branch]);
  // Claims that can't be read are the brain's outage, not someone's work: throw, so the publish is left owed, not
  // handed over.
  const claims = facts.claims(id);
  if (claimsNote !== null || "unreadable" in claims) throw new Error(`the ticket's claims couldn't be read: ${claimsNote ?? ("unreadable" in claims ? claims.unreadable : "")}`);
  const work = workReasonsFor(id, facts, input.own);
  const all = [...ticket, ...work];
  if (all.length === 0) return { ok: true };
  return { ok: false, reason: sayReasons(all), ...(work.some((r) => !readLimit(r)) ? { acted: true as const } : {}) };
}
