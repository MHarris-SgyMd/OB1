/**
 * select.ts — the agent runner's selection rule (SMD-4087 cut 1), pure: over facts the dry run gathers, which
 * ticket a run would take, and why each other one is skipped. docs/agent-runner.md, "Choosing a ticket", is the
 * rule; README.md beside this file holds the criteria the approval vouches for (SMD-5000; SMD-4086's label did before).
 *
 * A ticket passes when every check below does, and the first that passes, in order of priority (urgent first,
 * none last) and then age, is the one a run takes. Nothing here reads the network or the disk: dry-run.ts gathers
 * the facts, and its --self-check holds each check to its fixtures. Where a fact can't be read whole, or placed in
 * time, the check holds the ticket: a rule that reads less than it needs must not pass a ticket it would refuse.
 */

/**
 * A Linear issue as the dry run reads it: its state, assignment, labels, the hashes of its text, its history and its
 * blockers.
 */
export type Ticket = {
  identifier: string;
  title: string;
  /** sha256 of the title as Linear answered it, as UTF-8, hex: what an approval binds (SMD-5000, migration 174). */
  titleSha256: string;
  /**
   * sha256 of the description as Linear answered it (none as ""), as UTF-8, hex; null where the read asked for no
   * description (the rework board's), which no approval matches.
   */
  descriptionSha256: string | null;
  /** Linear's priority: 1 urgent, 2 high, 3 medium, 4 low, 0 none. */
  priority: number;
  createdAt: string;
  stateType: string;
  stateName: string;
  assigneeId: string | null;
  delegateId: string | null;
  labelIds: string[];
  /**
   * The issue's history entries the dry run read, in any order: the rework board's alone (rework.ts `labelProof`, which
   * SMD-5492 moves onto a record too). The ready board's reads none, so its tickets hold none, and not whole.
   */
  history: HistoryEntry[];
  /** Whether `history` is the whole history (Linear pages it). */
  historyComplete: boolean;
  /** The issues that block this one, with their state type. */
  blockers: { identifier: string; stateType: string }[];
  /** Whether `blockers` came from every relation the issue has (Linear pages those too). */
  blockersComplete: boolean;
};

/**
 * One entry of a Linear issue's history. Linear can update an entry after it writes it (its `updatedAt` moves), so
 * an entry counts as written at its latest write; it can also fold several actors' description edits into one.
 */
export type HistoryEntry = {
  createdAt: string;
  updatedAt: string;
  /** The user who made the change; null for an integration or an automation. */
  actorId: string | null;
  /** Set when a bot (an integration, an assistant, a workflow) made it, even on a user's behalf. */
  botActor: string | null;
  addedLabelIds: string[];
  updatedDescription: boolean;
  /** Whether the entry changed the title. */
  titleChanged: boolean;
};

/** A work claim as the REST core's `list_claims` answers it (server-portable/store.ts, WorkClaim), the fields read here. */
export type Claim = { id: string; issue: string; piece: string | null; holder: string; label: string | null; state: string; expiresAt: string };

/** One ticket's claims, or why they could not be read. */
export type ClaimsRead = { claims: Claim[]; truncated: boolean } | { unreadable: string };

/**
 * An unreleased claim on a ticket near the one asked, as `claimed_neighbours` answers it
 * (server-portable/core/neighbours.ts), the fields read here.
 */
export type NeighbourClaim = { holder: string; piece: string | null; state: string; expiresAt: string };
/**
 * A ticket near the one asked that holds an unreleased claim: its key, how it stands to the ticket (or, at two links,
 * to `via`, the settled ticket between), and its claims.
 */
export type Neighbour = { key: string; relation: string; via: { key: string; relation: string } | null; claims: NeighbourClaim[] };
/**
 * One ticket's claimed neighbours as the stable brain answers them (SMD-5137), or why the check could not run. `known`
 * is whether the brain holds the ticket's own row; null when the answer doesn't say (a server between SMD-5137's
 * PR 1 and PR 2), which the rule reads as not known.
 */
export type NeighboursRead = { known: boolean | null; neighbours: Neighbour[] } | { notRun: string };

/**
 * The pull requests whose head is one branch: whether any is open, and of those into DEFAULT_BRANCH, whether any
 * merged and the head commits of the merged and closed ones. Null when there is none. `ended` gives when each merged
 * or closed one, into any base, was opened: precheck.ts tells by it which were opened since the run began.
 */
export type BranchPrs = { open: boolean; merged: boolean; closedHeads: string[]; ended?: { createdAt: string }[] };

/**
 * The branch this repo's work lands on. A PR merged or closed into another branch (a stacked PR, or one GitHub
 * closed when its base was deleted) leaves its work short of it, so it frees nothing.
 */
export const DEFAULT_BRANCH = "main";

/** A branch, and the commit it points at (null when it couldn't be read). */
export type Branch = { name: string; sha: string | null };

/** A worktree, its branch when it has one, and the commit it points at (null when it couldn't be read). */
export type Worktree = { path: string; branch: string | null; sha: string | null };

/** An open pull request: its number, title, body, head branch and author. */
export type OpenPr = { number: number; title: string; body: string; head: string; author: string };

/** What the dry run found beyond the board: branches and worktrees, open pull requests, claims, and a branch's PRs. */
export type Facts = {
  /** Every branch it read: this repo's (the runner's App pushes there too) and the main checkout's local ones. */
  branches: Branch[];
  /** The main checkout's worktrees: each path, its branch when it has one, and its commit. */
  worktrees: Worktree[];
  openPrs: OpenPr[];
  /** GitHub accounts whose PR bodies count: the maintainer's and the bot's. Case does not matter. */
  trustedAuthors: string[];
  /** Each ticket's claims, by identifier. */
  claims: (identifier: string) => ClaimsRead;
  /** The PRs whose head is `branch`: null when there is none, undefined when they weren't looked up. */
  prsOfBranch: (branch: string) => BranchPrs | null | undefined;
  /**
   * Each candidate's claimed neighbours (SMD-5137), by identifier: the dry run reads them; absent where nothing read
   * them (the publish's re-check), and then the neighbour check says it did not run.
   */
  neighbours?: (identifier: string) => NeighboursRead;
};

/** What the rule needs besides the facts: the hand-back label's id, from Linear. */
export type Rules = { handedBackLabelId: string };

/**
 * One ticket's verdict: taken, or skipped with every reason found. `notes` are what a check that could not run says
 * beside a verdict it didn't decide (SMD-5137: the neighbour check, which takes the ticket and says so): select gives
 * every verdict its list, empty where nothing was said; optional so a verdict built elsewhere needs none. `approval` is
 * the approval the ticket passed the approval check on (SMD-5000), null where none did; select gives every verdict one.
 */
export type Verdict = { identifier: string; title: string; take: boolean; reasons: string[]; notes?: string[]; approval?: TicketApproval | null };

/** A blocker in one of these states no longer blocks. */
export const SETTLED_STATE_TYPES = ["completed", "canceled", "duplicate"];
/** `list_claims`'s largest page (server-portable/core/schemas.ts): a reply still truncated there hides claims. */
export const CLAIMS_LIMIT = 1000;
/** A ticket id as the brain's claims accept one: a team key (a letter, then letters or digits), a dash, a number. */
export const TICKET_ID = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/;
/**
 * Code points that change how text looks, or show as nothing a reader can check: controls, format characters (bidi
 * among them), line and paragraph separators, default-ignorable ones (zero-width spaces, fillers, tag characters),
 * private-use and unassigned ones, whose look depends on the font, and U+2800, the braille blank, which shows
 * nothing yet is neither whitespace nor default-ignorable. dry-run.ts shows each as <U+XXXX>, and a title holding one
 * holds its ticket. (U+2800 is added by String.fromCodePoint, so this file holds no escape for it.)
 */
export const HIDDEN_TEXT = new RegExp(String.raw`[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}` + String.fromCodePoint(0x2800) + "]", "u");

/**
 * Whether `text` names the ticket as a whole id: `smd-4087` in `michaelharris/smd-4087-cut1` or `SMD-4087` in a
 * title, never `smd-408` inside `smd-4087`. Case does not matter; a letter or digit right before it, or a digit right
 * after it, means another id. An id that is no ticket id names nothing (workReasons holds such a ticket).
 */
export function mentionsTicket(text: string, identifier: string): boolean {
  const m = TICKET_ID.exec(identifier);
  if (!m) return false;
  return new RegExp(`(^|[^A-Za-z0-9])${m[1]}-${m[2]}(?![0-9])`, "i").test(text);
}

/**
 * The branch a claim's label names for its ticket: the last word with a slash in it that names the ticket, without
 * the brackets, quotes or punctuation around it. CLAUDE.md asks for a label naming the tool, the machine and the
 * branch, and its example ends with the branch. Null when no word does: the claim then has no PR to free it.
 */
export function branchOfLabel(label: string | null, identifier: string): string | null {
  if (!label) return null;
  const words = label
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/^[(\[{<"'`]+/, "").replace(/[)\]}>"'`,;:.!?]+$/, ""))
    .filter((w) => w.includes("/") && mentionsTicket(w, identifier));
  return words.length ? words[words.length - 1] : null;
}

const time = (iso: string): number => Date.parse(iso);

/**
 * An open approval as the stable brain's `ticket_approvals` listing answers it (server-portable/approvals.ts,
 * Approval), the fields read here. `live` is the brain's: open, its decider a decider now and holding a key not revoked, and
 * for an agent decider's, its text held to SMD-5001's and SMD-5605's rules.
 */
export type TicketApproval = {
  id: string;
  seq: number;
  ticket: string;
  titleSha256: string;
  descriptionSha256: string;
  /** The Linear time of the board-sync copy the hashes were read from; null when the copy held none. */
  linearUpdatedAt: string | null;
  policy: string | null;
  reasons: string | null;
  /** Stamped from the key that approved: its name, its agent id and its registry kind then (`operator`, `agent`, `ingested`, null). */
  decider: { name: string; agentId: string; kind: string | null };
  approvedAt: string;
  live: boolean;
  notLive: string[] | null;
  /** Whether both hashes equal the brain's copy now (the listing's `matchesCopy`); null when there is no copy or it wasn't said. */
  matchesCopy: boolean | null;
};

/**
 * Every open approval in the brain, by ticket (`of`), the tickets holding one (`tickets`, upper-cased as the brain keys
 * them), and the runner's own key's agent id; or why they could not be read.
 */
export type ApprovalsRead = { ownAgentId: string; tickets: string[]; of: (identifier: string) => TicketApproval[] } | { unreadable: string };

/**
 * The runner's last run on a ticket that counts against its approvals, none, or why its records can't say. `endsAt` is
 * when the attempt ended (review pass 2): a published run's PR's end, or the run's own end (its start where its record
 * keeps none, as a run that died before step 0 settled it does); null while a published run's PR is open, when the
 * ticket is still the runner's.
 */
export type LastRunRead = { run: string; startedAt: string; outcome: string | null; endsAt: string | null } | null | { unreadable: string };

/** What the approval check reads besides the ticket: the brain's approvals, and the runner's own last run on each ticket. */
export type ApprovalFacts = { read: ApprovalsRead; lastRun: (identifier: string) => LastRunRead };

/**
 * How a reason that is the runner's own records failing it begins: a limit of the runner's, not anyone's act (precheck.ts
 * `readLimit`).
 */
export const RUN_RECORDS_LIMIT = "the runner's run records can't say";

/**
 * How much newer than a run's attempt's end an approval must be to count after it (review passes 1 and 2): the
 * approval's time is the brain's clock (Postgres, in the podman VM, which drifts after the Mac sleeps) and the run's
 * the Mac's. An approval within the margin of that end is read as given before it: a drift then holds a ticket, never
 * passes one.
 */
export const APPROVAL_CLOCK_MARGIN_MS = 10 * 60_000;

/**
 * How a ticket the runner ran is approved again (review pass 1): `approve_ticket` with the same text, policy and reasons
 * answers `unchanged` and keeps the old approval's time, so the old one is withdrawn first.
 */
export const APPROVE_AGAIN = "withdraw_ticket_approval, then approve_ticket (the same approval again answers unchanged and keeps its old time)";

/** An approval's decider and time, in words. */
export const approvalWords = (a: TicketApproval): string => `${a.decider.name}'s approval of ${a.approvedAt}`;

/**
 * The approval check (SMD-5000; docs/agent-runner.md, "Choosing a ticket"): an approval in the brain that counts, whose
 * hashes match the ticket's text as Linear answers it now. One counts when it is live (the brain's word: open, its
 * decider a decider now, holding a key not revoked), was made with an operator key (the maintainer's pick of 2026-12-20:
 * a declared agent decider's waits for SMD-5002) that is not the runner's own, and was given after the runner's last
 * attempt on the ticket ended, unless that run ended in an environment failure (a ticket handed back needs a fresh
 * approval; approvals.ts `attemptEnd`: a published run's while its PR is open holds the ticket). Approvals that can't be
 * read, or run records that can't say, hold the ticket. The answer names the
 * approval taken (the newest that counts and matches), or every reason none was.
 */
export function approvalVerdict(t: Ticket, facts: ApprovalFacts): { reasons: string[]; approval: TicketApproval | null } {
  const held = (why: string) => ({ reasons: [why], approval: null });
  if ("unreadable" in facts.read) return held(`its approvals can't be read: ${facts.read.unreadable}`);
  const last = facts.lastRun(t.identifier);
  if (last !== null && "unreadable" in last) return held(`${RUN_RECORDS_LIMIT} whether it ran ${t.identifier} since an approval: ${last.unreadable}`);
  if (last !== null && (!Number.isFinite(time(last.startedAt)) || (last.endsAt !== null && !Number.isFinite(time(last.endsAt))))) return held(`${RUN_RECORDS_LIMIT} when its run ${last.run} on it started or ended`);
  // A published run whose PR is open holds the ticket for the runner: no approval counts, and one given now would be
  // older than the PR's end, so it won't count after it either (review pass 2: the advice to approve again sat on
  // tickets in review).
  if (last !== null && last.endsAt === null) return held(`the runner's run ${last.run} on it is published and its draft PR open: the ticket is the runner's until the PR ends, and an approval given before then won't count after it`);
  const own = facts.read.ownAgentId;
  const all = [...facts.read.of(t.identifier)].sort((a, b) => b.seq - a.seq);
  if (!all.length) return held("no approval in the brain (approve_ticket): a label approves nothing");
  const out: string[] = [];
  const counted = all.filter((a) => {
    const said = approvalWords(a);
    if (!a.live) out.push(`${said} is not live (${a.notLive?.length ? a.notLive.join(", ") : "the brain doesn't say why"})`);
    else if (a.decider.agentId === own) out.push(`${said} was made with the runner's own key, which never approves its own work`);
    else if (a.decider.kind !== "operator") out.push(`${said} was made with a key of kind ${a.decider.kind ?? "none"}: the runner counts an operator key's alone until SMD-5002`);
    else if (!Number.isFinite(time(a.approvedAt))) out.push(`${said} holds a time the rule can't read`);
    else if (last !== null && last.endsAt !== null && time(a.approvedAt) <= time(last.endsAt) + APPROVAL_CLOCK_MARGIN_MS) out.push(`${said} was given before the runner's run of ${last.startedAt} on it ended (${last.outcome ?? "unfinished"}, at ${last.endsAt}), or within ${APPROVAL_CLOCK_MARGIN_MS / 60_000} minutes after: a ticket the runner ran needs a fresh approval, given after its run ended: ${APPROVE_AGAIN}`);
    else return true;
    return false;
  });
  if (t.descriptionSha256 === null) return { reasons: [...out, "its description wasn't read, so no approval can be matched to its text"], approval: null };
  const match = counted.find((a) => a.titleSha256 === t.titleSha256 && a.descriptionSha256 === t.descriptionSha256);
  if (match) return { reasons: [], approval: match };
  for (const a of counted) {
    const changed = [a.titleSha256 !== t.titleSha256 ? "title" : null, a.descriptionSha256 !== t.descriptionSha256 ? "description" : null].filter((x) => x !== null).join(" and ");
    const next = a.matchesCopy === true
      ? "board-sync hasn't copied the edit yet (the brain's copy still holds the approved text): approve it again once it has, when ticket_approvals shows the copy's linearUpdatedAt at Linear's updatedAt"
      : a.matchesCopy === false
        ? "the brain's copy has changed since: approve it again now"
        : "approve it again once board-sync has copied the ticket";
    out.push(`its ${changed} in Linear ${changed.includes(" and ") ? "are" : "is"} not the text ${approvalWords(a)} approved${a.linearUpdatedAt ? ` (board-sync's copy of ${a.linearUpdatedAt})` : ""}: ${next}`);
  }
  return { reasons: out, approval: null };
}

/** The hand-back check: a ticket the runner handed to a person (`agent-handed-back`) is the person's until the label is off. */
export function handedBackReasons(t: Ticket, rules: Rules): string[] {
  return t.labelIds.includes(rules.handedBackLabelId) ? ["handed back to a person (agent-handed-back): the maintainer takes that label off, and approves the ticket again"] : [];
}

/** The board checks: state Backlog, assigned to no one and delegated to no agent, every blocker settled, and a title with nothing hidden in it. */
export function boardReasons(t: Ticket): string[] {
  const out: string[] = [];
  if (t.stateType !== "backlog" || t.stateName !== "Backlog") out.push(t.stateName === "Backlog" ? `in a state named Backlog but of type ${t.stateType}` : `in ${t.stateName}, not Backlog`);
  if (t.assigneeId) out.push("assigned to someone");
  if (t.delegateId) out.push("delegated to an agent");
  if (!t.blockersComplete) out.push("it has more relations than the dry run reads, so an open blocker could be among the rest");
  const open = t.blockers.filter((b) => !SETTLED_STATE_TYPES.includes(b.stateType));
  if (open.length) out.push(`blocked by ${open.map((b) => b.identifier).join(", ")}`);
  if (HIDDEN_TEXT.test(t.title)) out.push("its title holds characters that don't show, so what it says can't be seen whole");
  return out;
}

/**
 * The checks that need nothing beyond the board and the approvals: the hand-back label's, the approval's and the
 * board's, and the approval the ticket passed on. A ticket failing them needs no other read.
 */
export function firstVerdict(t: Ticket, rules: Rules, approvals: ApprovalFacts): { reasons: string[]; approval: TicketApproval | null } {
  const approved = approvalVerdict(t, approvals);
  return { reasons: [...handedBackReasons(t, rules), ...approved.reasons, ...boardReasons(t)], approval: approved.approval };
}

/**
 * The "nobody's work" checks (CLAUDE.md step 1). No branch or worktree naming the ticket is unmerged work: a branch
 * is done with only when a PR from it merged or closed into DEFAULT_BRANCH at the commit it points at now, and none
 * of its PRs is open; newer commits, or none of that, may be work not merged or not pushed. Each reason says why the
 * branch holds, and a branch whose PRs weren't looked up says so. No open PR names it: by its head branch or title
 * from anyone, or by its body when the maintainer or the bot wrote it. Its claims hold nothing: a live claim always
 * holds the work, and one whose PR merged or closed is stale and named for the maintainer; a lapsed claim never
 * released holds it unless its PR merged or closed, since it may be work paused on another machine. A claim's PR is
 * found by the branch its label names for the ticket (branchOfLabel). A claim in a state the rule doesn't know holds
 * it. An unreleased piece claim always holds it. Claims that can't be read hold the ticket too, and so does a list
 * cut at CLAIMS_LIMIT.
 */
export function workReasons(identifier: string, facts: Facts): string[] {
  if (!TICKET_ID.test(identifier)) return [`its id ${identifier} is no ticket id the rule can match against branches and claims`];
  const out: string[] = [];
  /** Why a branch at `sha` still holds the ticket, or null when it is done with. */
  const holds = (name: string | null, sha: string | null): string | null => {
    if (name === null) return "detached";
    const prs = facts.prsOfBranch(name);
    if (prs === undefined) return "its PRs not looked up";
    if (prs === null) return "no PR";
    if (prs.open) return "a PR open";
    if (sha !== null && prs.closedHeads.includes(sha)) return null;
    return `no PR of it merged or closed into ${DEFAULT_BRANCH} at its commit`;
  };
  const branches = [
    ...new Set(
      facts.branches
        .filter((b) => mentionsTicket(b.name, identifier))
        .map((b) => [b.name, holds(b.name, b.sha)] as const)
        .filter(([, why]) => why !== null)
        .map(([name, why]) => `${name} (${why})`),
    ),
  ];
  if (branches.length) out.push(`${branches.length > 1 ? "branches" : "branch"} ${branches.join(", ")}`);
  const trees = facts.worktrees
    .filter((w) => mentionsTicket(w.path, identifier) || (w.branch !== null && mentionsTicket(w.branch, identifier)))
    .map((w) => [w, holds(w.branch, w.sha)] as const)
    .filter(([, why]) => why !== null)
    .map(([w, why]) => (w.branch === null ? `${w.path} (detached)` : `${w.path} (on ${w.branch}: ${why})`));
  if (trees.length) out.push(`${trees.length > 1 ? "worktrees" : "worktree"} ${trees.join(", ")}`);
  const trusted = new Set(facts.trustedAuthors.map((a) => a.toLowerCase()));
  const prs = facts.openPrs.filter((p) => mentionsTicket(p.head, identifier) || mentionsTicket(p.title, identifier) || (trusted.has(p.author.toLowerCase()) && mentionsTicket(p.body, identifier)));
  if (prs.length) out.push(`open PR ${prs.map((p) => `${p.number} by ${p.author}`).join(", ")}`);
  const read = facts.claims(identifier);
  if ("unreadable" in read) {
    out.push(`claims can't be read: ${read.unreadable}`);
    return out;
  }
  if (read.truncated) out.push(`its claim list was cut at ${CLAIMS_LIMIT}, and the list has no cursor until SMD-3606`);
  for (const c of read.claims) {
    if (c.state === "released") continue;
    const who = c.label ? `${c.holder} (${c.label})` : c.holder;
    if (c.piece) {
      out.push(`a ${c.state} claim on its piece "${c.piece}" by ${who}`);
      continue;
    }
    const branch = branchOfLabel(c.label, identifier);
    const prsOf = branch ? (facts.prsOfBranch(branch) ?? null) : null;
    const prDone = !!prsOf && !prsOf.open && (prsOf.merged || prsOf.closedHeads.length > 0);
    if (c.state === "live") out.push(prDone ? `a stale live claim by ${who}, its PR ${prsOf?.merged ? "merged" : "closed"}: tell the maintainer` : `a live claim by ${who}, until ${c.expiresAt}`);
    else if (c.state === "lapsed") {
      if (!prDone) out.push(`a lapsed claim by ${who}, never released, ${prsOf?.open ? "its PR open" : "with no merged or closed PR found"}: maybe work paused on another machine`);
    } else out.push(`a claim by ${who} in a state the rule doesn't know (${c.state})`);
  }
  return out;
}

/** How one ticket stands to `of`, in words: `blocked_by` as "blocked by SMD-9"; a relation the rule doesn't know, as it came. */
function standsWords(relation: string, of: string, known = false): string {
  const words: Record<string, string> = { parent: "parent of", child: "child of", blocks: "blocks", blocked_by: "blocked by", relates_to: "related to", duplicate: "a duplicate of", original: "the original of" };
  return `${Object.hasOwn(words, relation) ? words[relation] : known ? "linked to" : relation} ${of}`;
}

/**
 * Where a neighbour stands: its key, and how it stands to the ticket, or at two links to the settled ticket between.
 * `known` words only the relations the rule knows, any other as "linked to": the brief's, since a relation is the
 * brain's word (SMD-5137 PR 3b review pass 2); the dry run says an unknown one as it came.
 */
export const neighbourWords = (n: Neighbour, known = false): string => (n.via ? `${n.key} (${standsWords(n.relation, n.via.key, known)}, which is settled and ${standsWords(n.via.relation, "it", known)})` : `${n.key} (${standsWords(n.relation, "it", known)})`);

/**
 * The neighbour check (SMD-5137; docs/agent-runner.md, "Choosing a ticket"): no ticket near this one, one link away or
 * two through a settled ticket (over relates-to or blocks links, one linked to at most 20 tickets, as the server walks
 * them), holds a live claim, as the stable brain's `claimed_neighbours` reads its synced links.
 * A live claim on a neighbour, a piece's or the whole ticket's, holds the ticket: code next door may be changing. A
 * lapsed one never released doesn't; the brief names it (PR 3b). A claim in a state the rule doesn't know holds it.
 * The brain must hold the ticket's own row (`known`): an empty list about a ticket it never took in says nothing, so
 * `known` false holds the ticket, and so does an answer that doesn't say (`known` null, the maintainer's call of
 * 2026-12-13). A check that could not run (no route on the brain before the release carrying it, a failed read,
 * board-sync not current: facts.ts boardSyncStale) holds nothing: the ticket is taken, and a note says the check did
 * not run (the maintainer's call of 2026-12-13). It is asked only of a ticket the label, board and work checks leave
 * clear.
 */
export function neighbourReasons(identifier: string, facts: Facts): { reasons: string[]; notes: string[] } {
  return neighbourVerdict(facts.neighbours?.(identifier) ?? { notRun: "the neighbours were not read" });
}

/**
 * The neighbour check on one answer (neighbourReasons' rule): the selection's, and the live run's read after its claim
 * (live.ts, SMD-5137 PR 3b), apply it alike.
 */
export function neighbourVerdict(read: NeighboursRead): { reasons: string[]; notes: string[] } {
  if ("notRun" in read) return { reasons: [], notes: [`the neighbour check did not run: ${read.notRun}`] };
  const reasons: string[] = [];
  if (read.known === null) reasons.push("the brain's neighbour answer doesn't say whether it holds the ticket (a server between SMD-5137's PR 1 and PR 2), so an empty list can't be read as none");
  else if (!read.known) reasons.push("the brain holds no row of its own for it (board-sync has not taken it in yet), so whether a ticket near it is claimed is not known");
  for (const n of read.neighbours) {
    for (const c of n.claims) {
      const whose = `${c.piece ? `on its piece "${c.piece}" ` : ""}by ${c.holder}`;
      if (c.state === "live") reasons.push(`a live claim on its neighbour ${neighbourWords(n)} ${whose}, until ${c.expiresAt}`);
      else if (c.state !== "lapsed") reasons.push(`a claim on its neighbour ${neighbourWords(n)} ${whose} in a state the rule doesn't know (${c.state})`);
    }
  }
  return { reasons, notes: [] };
}

/** Urgent first and none last, then the oldest first. */
export function byPriorityThenAge(a: Ticket, b: Ticket): number {
  const rank = (p: number) => (p >= 1 && p <= 4 ? p : 5);
  return rank(a.priority) - rank(b.priority) || time(a.createdAt) - time(b.createdAt);
}

/**
 * The one reason a ticket that passes every check is skipped: the ticket taken comes first. The schedule's tick reads
 * a verdict with this reason alone as its next candidate (cut 3c-2b).
 */
export const takenFirst = (taken: string): string => `a run takes one ticket, and ${taken} comes first`;

/**
 * Every ticket's verdict, in the order a run considers them. A ticket that fails the hand-back, approval or board
 * checks is skipped for those; one that passes them is held to the work checks, and one those leave clear to the
 * neighbour check, whose notes it carries (the dry run reads the neighbours of those alone, review pass 1). The first
 * that passes everything is taken, and each later one that does is skipped for that reason alone.
 */
export function select(tickets: Ticket[], facts: Facts, rules: Rules, approvals: ApprovalFacts): Verdict[] {
  let taken: string | null = null;
  return [...tickets].sort(byPriorityThenAge).map((t) => {
    const firstOf = firstVerdict(t, rules, approvals);
    const first = firstOf.reasons;
    const work = first.length ? [] : workReasons(t.identifier, facts);
    const near = first.length || work.length ? { reasons: [], notes: [] } : neighbourReasons(t.identifier, facts);
    const reasons = first.length ? first : [...work, ...near.reasons];
    if (reasons.length === 0 && taken !== null) reasons.push(takenFirst(taken));
    const take = reasons.length === 0;
    if (take) taken = t.identifier;
    return { identifier: t.identifier, title: t.title, take, reasons, notes: near.notes, approval: firstOf.approval };
  });
}
