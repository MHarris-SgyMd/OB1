/**
 * rework.ts — the rework rule (SMD-5325; docs/agent-runner.md, "Responding to review"), pure: over facts a dry run
 * gathers, which published ticket a rework round would take, why each other one is skipped, and the maintainer's
 * feedback a round would be handed. Nothing here reads the network or the disk, and nothing here runs a round: SMD-5327
 * builds the round, and until it lands no tick takes a rework verdict. rework-reads.ts (PR 2) gathers its facts for the
 * dry run, which alone shows its verdicts.
 *
 * It lives apart from select.ts, which the probe stamp hashes (the maintainer's choice, 2026-12-14): `labelProof` here
 * is the rule select.ts `labelReasons` held agent-ready to, for any label, until SMD-5000 PR 2a moved the ready rule
 * onto an approval in the brain; SMD-5492 moves agent-rework onto a record too. The "nobody's work" and neighbour checks are select.ts's own, called unchanged on facts that leave out the
 * published run's own branch, PR and claim.
 *
 * Where a fact can't be read whole, or placed in time, the check holds the ticket, as select.ts's do.
 */

import { feedbackProblem } from "./brief.ts";
import { SETTLED_STATE_TYPES, byPriorityThenAge, neighbourReasons, takenFirst, workReasons, type Facts, type HistoryEntry, type NeighbourClaim, type Ticket } from "./select.ts";
import { hiddenInTicket } from "./text.ts";

const time = (iso: string): number => Date.parse(iso);
/** When an entry was last written: its creation, or Linear's later update of it (select.ts reads entries so too). */
const lastWrite = (h: HistoryEntry): number => Math.max(time(h.createdAt), time(h.updatedAt));

/**
 * A label's proof (the rule select.ts `labelReasons` held agent-ready to before SMD-5000 PR 2a, for any label): the
 * history is read whole and every time in it can be read; then, of the entries written at or after the label's last
 * add, every add of the label is the maintainer's own, made directly, with no bot, and none changes the description or
 * the title, whoever made it. `lastAdd` is when the label was last added (ms), null when no add is in the history or a
 * check before that one failed. A label the ticket doesn't carry has nothing to prove: its caller says it is missing,
 * and no old add of it is read (where labelReasons read on; review pass 1: a missing label's history only told the
 * maintainer to add it again).
 */
export function labelProof(t: Ticket, labelId: string, name: string, maintainerId: string): { reasons: string[]; lastAdd: number | null } {
  if (!t.labelIds.includes(labelId)) return { reasons: [], lastAdd: null };
  if (!t.historyComplete) return { reasons: [`its history runs past what the dry run reads, so who added ${name}, and what changed after, can't be checked whole`], lastAdd: null };
  if (t.history.some((h) => !Number.isFinite(time(h.createdAt)) || !Number.isFinite(time(h.updatedAt)))) return { reasons: ["its history holds a time the dry run can't read"], lastAdd: null };
  const adds = t.history.filter((h) => h.addedLabelIds.includes(labelId));
  if (!adds.length) return { reasons: [`its history shows no one adding ${name} (Linear logs nothing in an issue's first minutes), so the maintainer adds it again`], lastAdd: null };
  const lastAdd = Math.max(...adds.map((h) => time(h.createdAt)));
  const found = new Set<string>();
  for (const h of t.history.filter((e) => lastWrite(e) >= lastAdd)) {
    if (h.addedLabelIds.includes(labelId)) {
      if (h.actorId !== maintainerId) found.add(`${name} was added by ${h.actorId ?? "an integration or automation"}, not the maintainer`);
      else if (h.botActor) found.add(`${name} was added through ${h.botActor}, not by the maintainer directly`);
    }
    if (h.updatedDescription) found.add(`its description changed in the entry of ${name}'s last add, or after it: the maintainer adds the label again, on its own, to approve the text`);
    if (h.titleChanged) found.add(`its title changed in the entry of ${name}'s last add, or after it: the maintainer adds the label again, on its own, to approve the text`);
  }
  return { reasons: [...found], lastAdd };
}

/** When `labelId` was last added (ms), or null: no add in the history, or a time that can't be read. */
export function lastAddOf(t: Ticket, labelId: string): number | null {
  const adds = t.history.filter((h) => h.addedLabelIds.includes(labelId)).map((h) => time(h.createdAt));
  return adds.length && adds.every(Number.isFinite) ? Math.max(...adds) : null;
}

/**
 * The latest write, in ms, over every history entry adding `labelId` that `labelProof` reads (those last written at or
 * after the label's last add, `lastAddOf`): an entry's `updatedAt`, or its `createdAt` where that is later. Null as
 * `lastAddOf` is, or when a time can't be read. Linear can fold a later change into an add's entry, its `createdAt`
 * kept: a re-add, or an unrelated change (a priority, another actor's edit), so a move of this can't be told apart
 * from a re-add. A round's step 8 reads a move of it as the label added again (precheck.ts `roundLabelsOf`; SMD-5327
 * PR 2b review pass 2), and the rework rule holds a ticket whose maintainer feedback was written in the span from the
 * add to this write (`feedbackFor`'s `foldedTo`; review pass 4, the maintainer's call, replacing pass 3's window to
 * this write). Every such entry counts, not only the last add's own: an older add rewritten after the last one moves it
 * too (review pass 4).
 */
export function lastAddWrittenOf(t: Ticket, labelId: string): number | null {
  const at = lastAddOf(t, labelId);
  if (at === null) return null;
  const writes = t.history.filter((h) => h.addedLabelIds.includes(labelId)).map(lastWrite);
  return writes.every(Number.isFinite) ? Math.max(...writes.filter((w) => w >= at)) : null;
}

/**
 * The runner's own published run of a ticket, as its record says (record.ts RunRecord): the run, its PR and branch, the
 * commit the runner last pushed to it (the publish's, or the last round's), its claim, whether the claim's token is
 * still kept beside the runner's secrets, the rounds that counted (record.ts `rounds`, those whose worker session
 * started; SMD-5327), where the next round's feedback window starts (`lastReadAt`: the last round whose push landed's
 * `windowEnd`, agent-rework's add it was taken by, from SMD-5327 PR 2d, so feedback made after that add and before the
 * round read the PR is the next round's, SMD-5551; its read time on an entry written before; null when none has landed:
 * the PR's opening stands in; review pass 5, so feedback written while a round works is the next round's; SMD-5327 PR 1
 * review pass 2, so feedback a round that pushed nothing read is the next round's too), whether step 0 found CI
 * failing on the head the runner last pushed (`ci.failed`), which relabels the ticket for a person, whether a relabel
 * for a person is
 * still owed in the record (an owed `label` step, step 0 retrying it), and whether its PR is open as GitHub last
 * answered (null when not read). `tokenOdd` when the token's path is there but isn't a file, or can't be looked at
 * (claims.ts `tokenState` `odd`; PR 2 review pass 8).
 * `pushUnsettled`, the round whose push may have landed or not (record.ts `ReworkRound.pushed` `maybe`), when no
 * later round's push landed or may have: its `pushedHead` is then empty, and the ticket held (SMD-5327 PR 1 review
 * pass 1); a round whose head was written with no outcome and no end (killed mid-push) is read so too (review pass 3).
 * `readUnreadable`, the latest round whose push landed, when where its window ended doesn't parse (its `windowEnd`
 * present and no time, or with none its read time no time): which feedback that push answered can't be told, so the
 * ticket is held (review pass 3; PR 2d).
 * `lastN`, the highest round number any entry of the record holds, counted or not (record.ts `readRounds`), absent when
 * none: the next round's number is past it, never `rounds` + 1, since a round step 8 ended `again` is an entry not
 * counted (SMD-5327 PR 2b review pass 4; round-run.ts `roundStart` numbers its round by it, PR 2c-1).
 */
export type PublishedRun = { run: string; pr: number; branch: string; pushedHead: string; claimId: string; tokenKept: boolean; tokenOdd?: true; pushUnsettled?: number; readUnreadable?: number; rounds: number; lastN?: number; lastReadAt: string | null; ciFailed: boolean; relabelOwed: boolean; prOpen: boolean | null };

/** One piece of feedback on a PR: a PR comment, a review's body, or a review's comment on a line. */
export type FeedbackItem = {
  kind: "comment" | "review" | "line";
  /** The GitHub login that wrote it. */
  author: string;
  /**
   * When it counts from: a comment's creation, a review's submission, and a line comment's review's submission, not
   * when it was drafted (docs). Null while the review is not submitted.
   */
  at: string | null;
  /** When it was last edited (GraphQL `lastEditedAt`), or null when never. */
  editedAt: string | null;
  /**
   * Its Markdown as written (GraphQL `body`): what the window, the empty-body test and FEEDBACK_BOUNDS count, and what
   * brief.ts `feedbackProblem` reads for a character that doesn't show. No model reads it.
   */
  body: string;
  /**
   * The HTML GitHub renders from it (GraphQL `bodyHTML`, sanitised by GitHub), from which feedback-html.ts builds what
   * a round's model reads (brief.ts `feedbackModelText`, in `feedbackSection` and run.ts `roundResumeFindings`;
   * SMD-5327 PR 2b-2): what the maintainer saw on the PR, code, links and a suggestion's lines kept, and nothing the
   * page hides. Null or absent when GitHub gave none, which `feedbackProblem` refuses for an item whose body isn't
   * empty: the read is incomplete, and the body is never read in its place.
   */
  html?: string | null;
  /**
   * A review's state (`COMMENTED`, `APPROVED`, `CHANGES_REQUESTED`, `DISMISSED`, `PENDING`), and for a line comment its
   * review's, so a dismissed review's line comments are withdrawn with it (review pass 5); null for a PR comment.
   */
  reviewState: string | null;
  /** A line comment's file and line (null for an outdated one with no line). */
  path?: string;
  line?: number | null;
  /**
   * A review the maintainer hid (GraphQL `isMinimized`): kept so its verdict still counts where step 0's REST read,
   * which has no hidden flag, counts it, but no feedback (SMD-5325 PR 2 review pass 4).
   */
  hidden?: boolean;
};

/**
 * A PR closed or reopened (GraphQL `ClosedEvent`, `ReopenedEvent`; SMD-5327 PR 2c-3b): when, and by whom (a login as
 * the feedback read names one: a Bot's with `[bot]`, a deleted account's ""). Any actor's counts (the runner's default,
 * "Decided by the maintainer, 2026-12-30").
 */
export type PrEvent = { kind: "closed" | "reopened"; at: string; actor: string };

/**
 * A PR as the rework read sees it: its number, author, head branch and the commit it is at, whether it is open (and
 * GitHub's own word for its state, `OPEN`, `CLOSED` or `MERGED`), when it was opened, its feedback, and its latest
 * closes and reopens (`events`, oldest first; SMD-5327 PR 2c-3b). `complete` is false when GitHub had more of any kind
 * of feedback than the read takes; the rule then holds the ticket. The events need no such flag: the read takes the
 * latest ones, so any made after a given time are among them, unless every one it takes is too.
 */
export type PrFeedback = { number: number; author: string; head: string; headSha: string; open: boolean; state: string; createdAt: string; items: FeedbackItem[]; events: PrEvent[]; complete: boolean };

/** How much feedback a round may be handed: the items, each item's length, and their length together. */
export const FEEDBACK_BOUNDS = Object.freeze({ items: 50, itemChars: 10_000, totalChars: 60_000 });

/** What the rework rule reads beyond the board: the work facts select.ts reads, the published runs, and each PR's feedback. */
export type ReworkFacts = Facts & {
  /** A ticket's published runs, as the runner's records hold them; `unreadable` when the records can't be read. */
  published: (identifier: string) => PublishedRun[] | { unreadable: string };
  /** A PR's feedback as GitHub's GraphQL answers it; `unread` with why (no read token, GitHub not answering). */
  feedback: (pr: number) => PrFeedback | { unread: string };
};

/** What the rework rule needs besides the facts: the labels' ids, the maintainer on both services, the App's logins, the cap. */
export type ReworkRules = {
  reworkLabelId: string;
  readyLabelId: string;
  handedBackLabelId: string;
  maintainerId: string;
  /** The maintainer's GitHub login (config `maintainerGithubLogin`); null while the config names none. */
  maintainerLogin: string | null;
  /**
   * The logins the runner's App opens PRs under, case aside: `<slug>[bot]`, as REST names it and the feedback read gives
   * a Bot's (PR 2 review pass 8).
   */
  botLogins: string[];
  /** `limits.reworkRounds`. */
  rounds: number;
  /**
   * The name of the brain key the runner claims under, as `claimed_neighbours` names a claim's holder; null when it
   * isn't known, and then no neighbour's claim is taken for the runner's.
   */
  runnerHolder: string | null;
};

/** A rework ticket's verdict: taken, or skipped with every reason; the PR and the feedback a round would be handed, counted. */
export type ReworkVerdict = { identifier: string; title: string; take: boolean; reasons: string[]; notes: string[]; pr: number | null; feedback: { comments: number; reviews: number; lines: number } | null };

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * The labels a rework ticket carries (docs, "Which ticket a tick takes"): agent-rework, held to agent-ready's proof;
 * and agent-ready as its publish left it with no agent-handed-back, its last add before the rework label's, or the
 * pair step 0's relabel for a CI failure on a head the runner pushed leaves (handed-back on, ready off: board.ts
 * `handBack`), handed-back's last add before the rework label's.
 */
export function reworkLabelReasons(t: Ticket, rules: ReworkRules, run: PublishedRun | null): { reasons: string[]; lastAdd: number | null } {
  const out: string[] = [];
  const labelled = t.labelIds.includes(rules.reworkLabelId);
  if (!labelled) out.push("not labelled agent-rework");
  const proof = labelProof(t, rules.reworkLabelId, "agent-rework", rules.maintainerId);
  const ready = t.labelIds.includes(rules.readyLabelId);
  const handed = t.labelIds.includes(rules.handedBackLabelId);
  if (handed && ready) out.push("labelled both agent-ready and agent-handed-back, which no step of the runner's leaves");
  else if (handed) {
    // With no published run, or several (`run` null), the run count is the reason (reworkReasons), not this (review
    // pass 1); without agent-rework, "not labelled agent-rework" is (review pass 3: its absent label has no add to
    // order).
    if (run !== null && labelled) {
      if (!run.ciFailed) out.push("handed back to a person (agent-handed-back) for something other than a CI failure the runner recorded: the maintainer removes that label and adds agent-ready again");
      // A proof that stopped early (its reasons say why) has nothing to order against (review pass 5).
      else if (proof.lastAdd !== null) out.push(...pairOrderReasons(t, "handed-back", rules, proof.lastAdd));
    }
  } else if (!ready) out.push("not labelled agent-ready, as its publish left it");
  else if (proof.lastAdd !== null) out.push(...pairOrderReasons(t, "ready", rules, proof.lastAdd));
  return { reasons: [...out, ...proof.reasons], lastAdd: proof.lastAdd };
}

/**
 * The pair label's order against agent-rework's last add (`reworkAt`, ms): agent-ready, or for step 0's relabel for a
 * CI failure agent-handed-back, last added before agent-rework was. agent-ready added again after agent-rework (a
 * hand-over, then its labels put back) leaves agent-rework from before it, vouching for nothing since: it is added
 * again (review pass 5); agent-handed-back added after it the same. A rework round's step 8 reads this rule too
 * (precheck.ts `roundTicketReasons`, SMD-5327 PR 2b review pass 1).
 */
export function pairOrderReasons(t: Ticket, pair: "ready" | "handed-back", ids: { readyLabelId: string; handedBackLabelId: string }, reworkAt: number): string[] {
  if (pair === "handed-back") {
    const handedAt = lastAddOf(t, ids.handedBackLabelId);
    if (handedAt === null) return ["when agent-handed-back was added can't be read, so it can't be placed before agent-rework"];
    return handedAt >= reworkAt ? ["agent-handed-back was added after agent-rework, so agent-rework asks for nothing since: the maintainer adds agent-rework again"] : [];
  }
  const readyAt = lastAddOf(t, ids.readyLabelId);
  if (readyAt === null) return ["when agent-ready was added can't be read, so it can't be placed before agent-rework"];
  return readyAt >= reworkAt ? ["agent-ready was added after agent-rework (the ticket handed back and put back since), so agent-rework asks for nothing since: the maintainer adds agent-rework again"] : [];
}

/** A tab or line break, which a title can't show as it is written (select.ts's board check refuses them, in HIDDEN_TEXT). */
const TITLE_BREAK = /[\t\n\r]/;

/**
 * The board checks for a rework ticket: In Progress, assigned to no one and delegated to no agent, every blocker
 * settled, a title with nothing hidden as the brief reads it (text.ts `hiddenInTicket`, exactly as on `main`: an
 * emoji's selector or joiner refused, so a round takes no title its brief would refuse; SMD-5327 PR 2b review passes 4,
 * 9 and 10) and no tab or line break, which `hiddenInTicket` lets through for a description but select.ts's board check
 * refuses in a title (review pass 5). Together they are `main`'s `HIDDEN_TEXT` read of the title, U+1D159, U+16FE4
 * and a lone surrogate taken as there (SMD-5580 holds them later). A round's step 8 reads it too.
 */
export function reworkBoardReasons(t: Ticket): string[] {
  const out: string[] = [];
  if (t.stateType !== "started" || t.stateName !== "In Progress") out.push(t.stateName === "In Progress" ? `in a state named In Progress but of type ${t.stateType}` : `in ${t.stateName}, not In Progress`);
  if (t.assigneeId) out.push("assigned to someone");
  if (t.delegateId) out.push("delegated to an agent");
  if (!t.blockersComplete) out.push("it has more relations than the dry run reads, so an open blocker could be among the rest");
  const open = t.blockers.filter((b) => !SETTLED_STATE_TYPES.includes(b.stateType));
  if (open.length) out.push(`blocked by ${open.map((b) => b.identifier).join(", ")}`);
  if (hiddenInTicket(t.title) !== null || TITLE_BREAK.test(t.title)) out.push("its title holds characters that don't show, so what it says can't be seen whole");
  return out;
}

/**
 * The maintainer's own feedback among a PR's items (`login`, case aside), left out before any time is read: what is not
 * submitted yet (a pending review, or a line comment drafted in one: its `at` is its review's submission; review pass
 * 1); the App's own (`botLogins`), even under a login configured as the maintainer's by mistake (review pass 3); a
 * dismissed review, withdrawn and no round's (review pass 4); and a hidden review, though its verdict counts (PR 2
 * review pass 4). `feedbackFor` and a round's read before its push (`takenFeedbackChanged`) read it alike.
 */
export function maintainersFeedback(items: FeedbackItem[], login: string, botLogins: string[]): FeedbackItem[] {
  const bot = (a: string): boolean => botLogins.some((b) => same(a, b));
  return items.filter((i) => same(i.author, login) && !bot(i.author) && !i.hidden && i.reviewState !== "PENDING" && i.reviewState !== "DISMISSED" && i.at !== null);
}

/** Whether any of those items holds a time that can't be placed: its own, or its edit's. */
const unplaceable = (mine: FeedbackItem[]): boolean => mine.some((i) => !Number.isFinite(time(i.at as string)) || (i.editedAt !== null && !Number.isFinite(time(i.editedAt))));

/**
 * Where a GitHub time falls against a Linear time (`at`, in ms: agent-rework's add, or a window's start, the add of the
 * round before), by whole seconds, since GitHub gives its events', reviews' and comments' times in whole seconds
 * (SMD-5327 PR 2c-3b review pass 1): `after`, in a later second; `before`, in an earlier one; `same`, in that time's own
 * second, where a time just after it reads as just before it, so its order can't be told; `unread`, a time that can't
 * be read. `actsSinceAdd` places every act by it, and `windowPlace` every item and edit of the window (review pass 2,
 * the maintainer's call of 2026-12-30, "Fix it here"), for the selection and a round's read before its push alike, its
 * start by `placeAgainstStart`.
 */
function placeAgainstAdd(iso: string, at: number): "after" | "before" | "same" | "unread" {
  const t = time(iso);
  if (!Number.isFinite(t) || !Number.isFinite(at)) return "unread";
  const s = Math.floor(t / 1000);
  const add = Math.floor(at / 1000);
  return s > add ? "after" : s < add ? "before" : "same";
}

/**
 * Where a GitHub time falls against the window's start (`since`, ms), by whole seconds as `placeAgainstAdd` places it,
 * save that a start at the PR's opening (`opened`, ms, the same time) holds nothing in its own second: nothing on a PR
 * comes before it opens, so a time in that second is after the start. A later round's start, a read's time or an add's,
 * keeps its second's doubt (SMD-5327 PR 2c-3b, after review pass 2).
 */
function placeAgainstStart(iso: string, since: number, opened: number): "after" | "before" | "same" | "unread" {
  const place = placeAgainstAdd(iso, since);
  return place === "same" && Number.isFinite(opened) && since === opened ? "after" : place;
}

/**
 * Where an item falls against the window (made after `since`, up to the label's last add, `labelAt`), each bound placed
 * by whole seconds (`placeAgainstStart`, `placeAgainstAdd`): `in`; `out`, in an earlier second than the start's or a
 * later one than the add's; `same`, in the start's own second or the add's, where which side of the bound it falls
 * can't be told (or a bound that can't be read). A start at the PR's opening (`opened`) holds nothing in its second. The
 * next round's window starts at this round's add (2026-12-30, item 4), so an item in the add's second is in doubt on
 * both sides: each window reads it `same`, and it is never silently either's (SMD-5327 PR 2c-3b review pass 2, the
 * maintainer's call of 2026-12-30, "Fix it here").
 */
const windowPlace = (i: FeedbackItem, since: number, labelAt: number, opened: number): "in" | "out" | "same" => {
  const start = placeAgainstStart(i.at as string, since, opened);
  const end = placeAgainstAdd(i.at as string, labelAt);
  if (start === "before" || end === "after") return "out";
  return start === "after" && end === "before" ? "in" : "same";
};

/** The items of the window: made after `since` and up to the label's last add (`labelAt`), both in ms, each bound placed by whole seconds (`windowPlace`; `opened`, the PR's opening). */
const windowOf = (mine: FeedbackItem[], since: number, labelAt: number, opened: number): FeedbackItem[] => mine.filter((i) => windowPlace(i, since, labelAt, opened) === "in");

/**
 * Why the window can't be read whole by whole seconds, or null (SMD-5327 PR 2c-3b review pass 2, the maintainer's call
 * of 2026-12-30, "Fix it here"): an item with a body made in the window's start's own second or the add's (`windowPlace`
 * `same`), or an item of the window edited in the add's own second, which may be an edit after the add, voiding it, or
 * one before. An item with no body is taken by no window, so its second holds nothing; an edit of an item made before
 * the window's start voids nothing, so neither does its second, nor does the start's second where the start is the PR's
 * opening (`opened`; `placeAgainstStart`). `feedbackFor` holds the ticket on it, and a round's read before its push ends
 * marked `step8End` (`takenFeedbackChanged`).
 */
function windowSecondsDoubt(mine: FeedbackItem[], since: number, labelAt: number, opened: number): { atAdd: number; atStart: number } | null {
  const made = withBody(mine).filter((i) => windowPlace(i, since, labelAt, opened) === "same");
  const edited = windowOf(mine, since, labelAt, opened).filter((i) => i.editedAt !== null && placeAgainstAdd(i.editedAt, labelAt) === "same").length;
  const atStart = made.filter((i) => placeAgainstStart(i.at as string, since, opened) !== "after").length;
  const atAdd = made.length - atStart + edited;
  return atAdd + atStart > 0 ? { atAdd, atStart } : null;
}

/** Those doubts in words: how many items, and which second (`windowSecondsDoubt`). */
const secondsWords = (d: { atAdd: number; atStart: number }, since: number, labelAt: number): string => {
  const iso = (ms: number): string => (Number.isFinite(ms) ? new Date(ms).toISOString() : "a time that can't be read");
  const parts = [
    ...(d.atAdd ? [`${d.atAdd} piece(s) of the maintainer's feedback made or edited in the same second as agent-rework's add (${iso(labelAt)})`] : []),
    ...(d.atStart ? [`${d.atStart} piece(s) made in the same second as the window's start (${iso(since)})`] : []),
  ];
  return `${parts.join(", and ")}: GitHub gives whole seconds, so which side of it each falls can't be told`;
};

/** Those with a body: a review whose body is empty says its piece in its line comments, which are items of their own. */
const withBody = (items: FeedbackItem[]): FeedbackItem[] => items.filter((i) => i.body.trim() !== "");

/**
 * The feedback a round would be handed (docs, "The feedback"): the maintainer's comments, review bodies and line
 * comments, counted from after `since` (where the last landed round's window ended, the agent-rework add it was taken
 * by, from SMD-5327 PR 2d, its read time on an entry written before; or the PR's opening) to the label's last
 * add (`labelAt`), a review not submitted or dismissed left out; and why the ticket is held instead. An item of the
 * maintainer's edited after the label's last add voids the label; a review requesting changes, by anyone but the App,
 * hands the PR over at step 0, so no round takes it; the items past FEEDBACK_BOUNDS, or none at all, hold it too.
 * Nothing by another login is read.
 *
 * `foldedTo` (`lastAddWrittenOf`, `labelAt` when absent) is the latest write of the label's add entries. Linear folds
 * later changes into an add's entry, a re-add or an unrelated one alike, so any of the maintainer's feedback made or
 * edited after the add and up to that write holds the ticket, never vouched for (SMD-5327 PR 2b review pass 4, the
 * maintainer's call, replacing pass 3's window to that write). Only feedback the window would count does: made after
 * `since`, with a body (review pass 5). The reason names both times and the way out: the label taken off and added
 * again a few minutes after the maintainer's last change, so Linear writes a new entry; a re-add folded into the same
 * entry keeps the hold.
 *
 * GitHub gives whole seconds, so the window's bounds, and an edit's place against the add, are read by whole seconds
 * (`windowPlace`): an item with a body made in the window's start's own second or the add's, or one of the window
 * edited in the add's, holds the ticket, its side of the bound unknown (`windowSecondsDoubt`; SMD-5327 PR 2c-3b review
 * pass 2, the maintainer's call of 2026-12-30, "Fix it here"). A start at the PR's opening holds nothing in its second,
 * since nothing on the PR comes before it (`placeAgainstStart`).
 */
export function feedbackFor(pr: PrFeedback, rules: ReworkRules, since: number, labelAt: number, foldedTo: number = labelAt): { items: FeedbackItem[]; reasons: string[] } {
  const reasons: string[] = [];
  if (!pr.complete) reasons.push("its PR holds more feedback than the read takes, so what the label vouches for can't be read whole");
  const login = rules.maintainerLogin;
  if (login === null) return { items: [], reasons: [...reasons, "the config names no maintainerGithubLogin, so no feedback can be told the maintainer's"] };
  const bot = (a: string): boolean => rules.botLogins.some((b) => same(a, b));
  // The latest submitted review of each reviewer but the App, as step 0 reads them (github.ts changesRequested).
  const latest = new Map<string, FeedbackItem>();
  // A review by a deleted account (author "") is skipped, as step 0 skips one with no user (PR 2 review pass 6).
  const decided = pr.items.filter((i) => i.kind === "review" && i.at !== null && i.author !== "" && !bot(i.author) && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(i.reviewState ?? ""));
  // A time that can't be read can't be ordered: every comparison with it is false, so the wrong review would stand as
  // a reviewer's latest. It holds the ticket, as any time the rule can't place does (review pass 2).
  if (decided.some((r) => !Number.isFinite(time(r.at as string)))) return { items: [], reasons: [...reasons, "a review holds a time the read can't place, so whether one still requests changes can't be told"] };
  for (const r of decided) {
    const key = r.author.toLowerCase();
    const prev = latest.get(key);
    if (!prev || time(r.at as string) >= time(prev.at as string)) latest.set(key, r);
  }
  const asking = [...latest.values()].filter((r) => r.reviewState === "CHANGES_REQUESTED").map((r) => r.author);
  if (asking.length) reasons.push(`a review requests changes (${asking.join(", ")}): step 0 hands the PR over, so no round takes it`);
  const mine = maintainersFeedback(pr.items, login, rules.botLogins);
  if (unplaceable(mine)) return { items: [], reasons: [...reasons, "the maintainer's feedback holds a time the read can't place"] };
  // Made or edited in the add's own second, or made in the window's start's: which side of it each falls can't be told,
  // as GitHub gives whole seconds (SMD-5327 PR 2c-3b review pass 2, the maintainer's call of 2026-12-30, "Fix it here").
  // The way out of the add's: a new add, in a later second; of the start's, which no add moves: the item hidden or
  // deleted, posted again for a round to take. A start at the PR's opening holds nothing in its second (`placeAgainstStart`).
  const opened = time(pr.createdAt);
  const doubt = windowSecondsDoubt(mine, since, labelAt, opened);
  if (doubt !== null) {
    const out = [...(doubt.atAdd ? ["take agent-rework off and add it again, so its add falls in a later second"] : []), ...(doubt.atStart ? ["hide or delete what was made in the window's start's second, and post it again for a round to take"] : [])];
    return { items: [], reasons: [...reasons, `${secondsWords(doubt, since, labelAt)}: ${out.join("; ")}`] };
  }
  // Made or edited in the span Linear folded into the add's entry: whether the add came after it can't be told. Only
  // what the window would count holds: an item made after `since`, with a body (review pass 5). Each bound placed by
  // whole seconds, its own second held above (review pass 2).
  const folded = (iso: string): boolean => placeAgainstAdd(iso, labelAt) === "after" && time(iso) <= foldedTo;
  const inFold = mine
    .filter((i) => placeAgainstStart(i.at as string, since, opened) === "after")
    .filter((i) => i.body.trim() !== "")
    .filter((i) => folded(i.at as string) || (i.editedAt !== null && folded(i.editedAt)));
  if (inFold.length) reasons.push(`${inFold.length} piece(s) of the maintainer's feedback made or edited after agent-rework's add (${new Date(labelAt).toISOString()}) and by its entry's latest write (${new Date(foldedTo).toISOString()}), where Linear may have folded in another change: take agent-rework off and add it again a few minutes after your last change to the ticket, so Linear writes a new entry; a re-add folded into the same entry keeps the hold`);
  const inWindow = windowOf(mine, since, labelAt, opened);
  // An edit voids the label only where the label vouched: the window's feedback (review pass 1). A comment written
  // after the add, or before the window's start (where the last landed round's window ended), is no round's, so its
  // edits void nothing.
  const edited = inWindow.filter((i) => i.editedAt !== null && placeAgainstAdd(i.editedAt, labelAt) === "after");
  if (edited.length) reasons.push(`the maintainer edited ${edited.length} piece(s) of feedback after agent-rework's last add, which voids it: the maintainer adds the label again to vouch for the new text`);
  const items = withBody(inWindow);
  if (!items.length) reasons.push("no feedback from the maintainer since the last landed round's window ended (or the PR opened) and up to agent-rework's last add");
  if (items.length > FEEDBACK_BOUNDS.items) reasons.push(`${items.length} pieces of feedback, past the ${FEEDBACK_BOUNDS.items} a round takes`);
  // Counted in characters (code points), as the reasons say, not UTF-16 units (review pass 4).
  const chars = (b: string): number => [...b].length;
  const long = items.filter((i) => chars(i.body) > FEEDBACK_BOUNDS.itemChars).length;
  if (long) reasons.push(`${long} piece(s) of feedback past ${FEEDBACK_BOUNDS.itemChars} characters`);
  const total = items.reduce((n, i) => n + chars(i.body), 0);
  if (total > FEEDBACK_BOUNDS.totalChars) reasons.push(`its feedback runs to ${total} characters, past the ${FEEDBACK_BOUNDS.totalChars} a round takes`);
  return { items, reasons };
}

/**
 * The acts on a PR since agent-rework's last add (`reworkAt`, ms) that end a round short with no push, and hold the
 * ticket at selection (SMD-5327 PR 2c-3b; "Decided by the maintainer, 2026-12-22", item 3, and 2026-12-30, items 1
 * and 3): the PR closed or reopened after the add, by anyone (`events`); then a review approving it, made after the
 * add, by the maintainer's GitHub login (`login`, case aside), not the App's (`botLogins`): "the maintainer's login
 * only" (2026-12-29, item 2). Its state is the review's current one, so an approval since dismissed no longer counts; a
 * hidden one still does, as its verdict does (`feedbackFor`). With no login, no approval is looked for (the caller
 * says why). `reasons` names each act placed after the add, for certain; `unplaceable` names the first time among them
 * whose order against the add can't be told: one that can't be read, or one in the add's own second
 * (`placeAgainstAdd`). Each is read whatever the other holds: selection holds on either, and a round's read before its
 * push ends short on a certain act whatever else is in doubt, marked `step8End` on a doubt only with none (round-push.ts
 * `roundPush`; review pass 2, the maintainer's call of 2026-12-30, "Clear act wins").
 */
export function actsSinceAdd(pr: PrFeedback, login: string | null, botLogins: string[], reworkAt: number): { reasons: string[]; unplaceable: string | null } {
  const reasons: string[] = [];
  const doubts: string[] = [];
  const addIso = Number.isFinite(reworkAt) ? new Date(reworkAt).toISOString() : "a time that can't be read";
  const inAddSecond = (what: string, at: string): string => `${what} at ${at}, in the same second as agent-rework's add (${addIso}): GitHub gives whole seconds, so whether it came after the add can't be told`;
  const events = pr.events.map((e) => ({ e, place: placeAgainstAdd(e.at, reworkAt) }));
  if (events.some((x) => x.place === "unread")) doubts.push(`a close or reopen of its PR #${pr.number} holds a time the read can't place`);
  const sameEvent = events.find((x) => x.place === "same");
  if (sameEvent !== undefined) doubts.push(inAddSecond(`its PR #${pr.number} was ${sameEvent.e.kind}`, sameEvent.e.at));
  const moved = events.filter((x) => x.place === "after").map((x) => x.e);
  if (moved.length) {
    const last = moved[moved.length - 1];
    reasons.push(`its PR #${pr.number} was closed or reopened since agent-rework's add (${moved.length} time(s), the last ${last.kind} at ${last.at} by ${last.actor || "a deleted account"})`);
  }
  if (login !== null) {
    const approvals = pr.items
      .filter((i) => i.kind === "review" && i.reviewState === "APPROVED" && i.at !== null && same(i.author, login) && !botLogins.some((b) => same(i.author, b)))
      .map((i) => ({ at: i.at as string, place: placeAgainstAdd(i.at as string, reworkAt) }));
    if (approvals.some((x) => x.place === "unread")) doubts.push(`an approval of its PR #${pr.number} by the maintainer holds a time the read can't place`);
    const sameApproval = approvals.find((x) => x.place === "same");
    if (sameApproval !== undefined) doubts.push(inAddSecond(`an approval of its PR #${pr.number} by the maintainer was made`, sameApproval.at));
    const since = approvals.filter((x) => x.place === "after");
    if (since.length) reasons.push(`its PR #${pr.number} was approved by the maintainer since agent-rework's add (at ${since[since.length - 1].at})`);
  }
  return { reasons, unplaceable: doubts[0] ?? null };
}

/** An item's identity, as a round's read before its push compares items: its kind, author (case aside), time and file; never its line. */
const itemId = (i: FeedbackItem): string => JSON.stringify([i.kind, i.author.toLowerCase(), i.at, i.path ?? null]);
/** Its words besides: its body and its edit time, never its HTML. */
const itemWords = (i: FeedbackItem): string => JSON.stringify([i.body, i.editedAt]);

/**
 * Whether the feedback a round took (`taken`, the items it was handed: `RoundInput.items`) is still the maintainer's
 * feedback in its window, as a round's read before its push asks (SMD-5327 PR 2c-3b; "Decided by the maintainer,
 * 2026-12-22", item 7, and 2026-12-29, item 5): the window read again from the PR as `feedbackFor` reads it (after
 * `since`, up to agent-rework's last add, the maintainer's alone, with a body), then the two compared as multisets, each
 * item by its kind, author (case aside), time and file, with its body and edit time (`editedAt`) the same; never its
 * HTML, which GitHub may render anew, nor its line, which GitHub nulls when the line is outdated. `changed` counts the
 * taken items not found so (edited, withdrawn: dismissed, hidden, resolved or deleted), `untaken` the window's items
 * the round didn't take (one restored: unhidden, unresolved). Feedback made after the add is outside the window, so no
 * round's yet (2026-12-30, item 2). `unplaceable` when one of the maintainer's items holds a time that can't be read,
 * or one with a body was made in the window's start's own second or the add's, or one of the window edited in the add's
 * (`windowSecondsDoubt`; review pass 2, the maintainer's call of 2026-12-30, "Fix it here"); a start at the PR's opening
 * holds nothing in its second (`placeAgainstStart`), as at selection.
 */
export function takenFeedbackChanged(pr: PrFeedback, taken: FeedbackItem[], login: string, botLogins: string[], since: number, reworkAt: number): { unplaceable: string } | { changed: number; untaken: number } {
  const mine = maintainersFeedback(pr.items, login, botLogins);
  if (unplaceable(mine)) return { unplaceable: "the maintainer's feedback holds a time the read can't place" };
  // An item made, or edited, in a bound's own second, as `feedbackFor` holds on it (review pass 2, "Fix it here").
  const opened = time(pr.createdAt);
  const doubt = windowSecondsDoubt(mine, since, reworkAt, opened);
  if (doubt !== null) return { unplaceable: secondsWords(doubt, since, reworkAt) };
  // Each identity's items, as taken and as read now: the same words pair off, one for one (a multiset); what is left
  // taken was edited or withdrawn, and what is left read now past those is the window's, untaken.
  const byId = new Map<string, { taken: string[]; now: string[] }>();
  const slot = (i: FeedbackItem) => byId.get(itemId(i)) ?? byId.set(itemId(i), { taken: [], now: [] }).get(itemId(i))!;
  for (const i of taken) slot(i).taken.push(itemWords(i));
  for (const i of withBody(windowOf(mine, since, reworkAt, opened))) slot(i).now.push(itemWords(i));
  let changed = 0;
  let untaken = 0;
  for (const { taken: t, now: n } of byId.values()) {
    const left = [...n];
    let unmatched = 0;
    for (const w of t) {
      const k = left.indexOf(w);
      if (k >= 0) left.splice(k, 1);
      else unmatched++;
    }
    changed += unmatched;
    untaken += Math.max(0, left.length - unmatched);
  }
  return { changed, untaken };
}

/**
 * The reasons a rework ticket gives before any read of its work (SMD-5325 review pass 2: the dry run reads claims and
 * branches' PRs only for a ticket that passes them): the labels and the board, the published runs (exactly one, its
 * claim's token kept, its pushed head recorded and settled, its last landed round's read time readable, no relabel
 * owed, under the round cap) and the maintainer's login. `run` is that one published run and `lastAdd` the label's last
 * add; both null when a check before the run's own held the ticket.
 */
export function reworkFirstReasons(t: Ticket, runs: PublishedRun[] | { unreadable: string }, rules: ReworkRules): { reasons: string[]; run: PublishedRun | null; lastAdd: number | null } {
  if ("unreadable" in runs) return { reasons: [`the runner's records can't be read: ${runs.unreadable}`], run: null, lastAdd: null };
  const run = runs.length === 1 ? runs[0] : null;
  const labels = reworkLabelReasons(t, rules, run);
  const first = [...labels.reasons, ...reworkBoardReasons(t)];
  if (runs.length !== 1) first.push(runs.length ? `${runs.length} published runs of it in the runner's records, where a round needs one` : "no published run of it in the runner's records");
  if (first.length || run === null || labels.lastAdd === null) return { reasons: first, run: null, lastAdd: null };
  const reasons: string[] = [];
  if (!run.tokenKept) reasons.push(run.tokenOdd ? `its published run's (${run.run}) claim's token can't be read: its path is there but isn't a file` : `its published run (${run.run}) no longer keeps its claim's token`);
  if (run.pushUnsettled !== undefined) reasons.push(`its published run's round ${run.pushUnsettled} may or may not have pushed, so whose push its PR's head is can't be told until a read of GitHub settles it`);
  if (run.readUnreadable !== undefined) reasons.push(`its published run's round ${run.readUnreadable} pushed, but where its feedback's window ended can't be read, so which feedback its push answered can't be told`);
  // A record with no head can't tell the runner's push from anyone's (PR 2 review pass 7), nor can one whose rounds
  // can't be read (record.ts `readRounds`, SMD-5327 PR 2b review pass 12); an unsettled push's empty head is said above.
  if (run.pushUnsettled === undefined && run.pushedHead === "") reasons.push(`its published run's record (${run.run}) names no pushed head it can read (none written, or a round's entry unreadable), so whose push its PR's head is can't be told`);
  // Step 0 relabels for a person on a CI failure; while that write is owed the ticket still reads agent-ready, and the
  // relabel could land under a round (review pass 2).
  if (run.relabelOwed) reasons.push(`its published run (${run.run}) still owes a relabel for a person, which step 0 retries: no round until it lands`);
  if (run.rounds >= rules.rounds) reasons.push(rules.rounds === 0 ? "rework is off (limits.reworkRounds is 0)" : `its PR has had ${run.rounds} round(s), the most limits.reworkRounds allows`);
  if (rules.maintainerLogin === null) reasons.push("the config names no maintainerGithubLogin, so no feedback can be told the maintainer's");
  return { reasons, run, lastAdd: labels.lastAdd };
}

/**
 * A rework ticket's reasons (docs, "Which ticket a tick takes"), and the feedback a round would be handed. The checks
 * before any read first (reworkFirstReasons); then those that need no read of GitHub: the run's branch not pushed
 * over, the run's claim live, and the "nobody's work" checks counting none of the run's own branch, PR or claim; then
 * its PR, read once (the one the run names, open, neither approved by the maintainer nor closed or reopened since the
 * label's add (`actsSinceAdd`, SMD-5327 PR 2c-3b), the App's, from the run's branch, at the commit the runner last
 * pushed), and the feedback; and last the neighbour checks, counting none of the run's own either. `since` is the
 * window's start as read (the last landed round's window's end, `PublishedRun.lastReadAt`, or the PR's opening), null
 * where the rule didn't reach it or it can't be read: a round is handed it with the items (round-run.ts
 * `RoundInput.since`), so its read before the push compares the same window. `run` and `lastAdd`, the published run
 * and agent-rework's last add (ms) the rule read, are given only where it reached the end (SMD-5327 PR 2d: rework-reads.ts
 * `readReworkTake` hands them to the round), else null.
 */
export function reworkReasons(t: Ticket, facts: ReworkFacts, rules: ReworkRules): { reasons: string[]; notes: string[]; pr: number | null; items: FeedbackItem[]; since: string | null; run: PublishedRun | null; lastAdd: number | null } {
  const none = { notes: [] as string[], pr: null, items: [] as FeedbackItem[], since: null, run: null, lastAdd: null };
  const head = reworkFirstReasons(t, facts.published(t.identifier), rules);
  if (head.run === null || head.lastAdd === null) return { ...none, reasons: head.reasons };
  const run = head.run;
  const reasons: string[] = [];
  // Held already: no read of GitHub (PR 2's is a GraphQL call on the read token's rate limit; review pass 1).
  if (head.reasons.length) return { ...none, pr: run.pr, reasons: head.reasons };
  // The checks that need no read of GitHub come before the feedback read, so a ticket they hold costs no GraphQL call
  // (PR 2 review pass 7). The run's own branch counts as the run's only while it is at the commit the runner last
  // pushed: a copy at another commit may hold a person's unpushed work (review pass 2). The PR's head is checked
  // against that commit after the read, so where they differ the head check holds the ticket. Any worktree on the
  // branch holds the ticket, whatever commit it is at and whatever it holds: a checkout to read the PR blocks rework
  // until it is removed (the maintainer's rule, SMD-5325 PR 2 review pass 4).
  // The run's own branch at another commit is said as what it is, someone's push, and left out of the work checks,
  // which would call it a branch with a PR open (PR 2 review pass 8). Other branches, and worktrees, count as before.
  const pushedOver = facts.branches.some((b) => b.name === run.branch && b.sha !== run.pushedHead);
  // The ticket's claims, read once, so the own-claim check and the work checks read one answer (review pass 5).
  const claims = facts.claims(t.identifier);
  const own: Facts = {
    ...facts,
    branches: facts.branches.filter((b) => b.name !== run.branch),
    openPrs: facts.openPrs.filter((p) => p.number !== run.pr),
    claims: (id) => {
      const read = id === t.identifier ? claims : facts.claims(id);
      return "unreadable" in read ? read : { ...read, claims: read.claims.filter((c) => c.id !== run.claimId) };
    },
  };
  // The run's own claim is left out of the work checks, so its state is read here: a round renews it, and one that
  // lapsed, ended or is gone from the brain would fail there (review pass 2).
  const unread: string[] = [];
  if (pushedOver) unread.push(`someone pushed to its branch since (its tip is not the commit the runner last pushed, ${run.pushedHead.slice(0, 9)})`);
  if (!("unreadable" in claims)) {
    const runClaim = claims.claims.find((c) => c.id === run.claimId);
    if (!runClaim) unread.push(`its published run's claim (${run.claimId}) is not among the ticket's claims`);
    else if (runClaim.state !== "live") unread.push(`its published run's claim (${run.claimId}) is ${runClaim.state}, not live`);
  }
  unread.push(...workReasons(t.identifier, own));
  if (unread.length) return { ...none, pr: run.pr, reasons: unread };
  const pr = facts.feedback(run.pr);
  if ("unread" in pr) return { ...none, pr: run.pr, reasons: [`its PR ${run.pr}'s feedback can't be read: ${pr.unread}`] };
  if (pr.number !== run.pr) reasons.push(`the read answered PR ${pr.number} for PR ${run.pr}`);
  if (!pr.open) reasons.push(`its PR ${run.pr} is not open`);
  // An approval by the maintainer since the add, or a close or reopen since it, would end the round short at its push
  // (round-push.ts `roundPush`), so the ticket is held here, no worker session spent on it (the maintainer's call,
  // 2026-12-30, "Hold at selection too"). The push still reads them, as they can change while the round works.
  const acts = actsSinceAdd(pr, rules.maintainerLogin, rules.botLogins, head.lastAdd);
  reasons.push(...acts.reasons.map((r) => `${r}: a round would end short at its push, so the maintainer adds agent-rework again for a round after it`), ...(acts.unplaceable !== null ? [acts.unplaceable] : []));
  if (!rules.botLogins.some((b) => same(b, pr.author))) reasons.push(`its PR ${run.pr} was opened by ${pr.author}, not the runner's App`);
  if (pr.head !== run.branch) reasons.push(`its PR ${run.pr} is from ${pr.head}, not the run's branch ${run.branch}`);
  // Someone else's push to the branch makes its head no longer the runner's: a round would build over their commits,
  // and the branch at that head would pass as the run's own below (review pass 4).
  if (pr.headSha !== run.pushedHead) reasons.push(`its PR ${run.pr}'s head is not the commit the runner last pushed (${run.pushedHead.slice(0, 9)}): someone pushed to its branch since`);
  const sinceAt = run.lastReadAt ?? pr.createdAt;
  const since = time(sinceAt);
  if (!Number.isFinite(since)) reasons.push("where the last landed round's window ended, or when the PR opened, can't be read");
  // The label vouches up to its last add's own time; feedback made or edited between that and the latest write of its
  // add entries is in a change Linear folded into the add, and holds the ticket (`lastAddWrittenOf`; SMD-5327 PR 2b
  // review pass 4, the maintainer's call, replacing pass 3's window to that write).
  const foldedTo = lastAddWrittenOf(t, rules.reworkLabelId);
  if (foldedTo === null) reasons.push("when agent-rework's add entries were last written can't be read");
  const fb = Number.isFinite(since) && foldedTo !== null ? feedbackFor(pr, rules, since, head.lastAdd, foldedTo) : { items: [], reasons: [] };
  reasons.push(...fb.reasons);
  // Feedback a round's brief can't carry holds the ticket here, where the dry run names the item and why, never at the
  // round's start, whose guard refuses it too (brief.ts `feedbackProblem`; the maintainer's call, 2026-12-22). The label
  // stays: the maintainer edits the item, which voids the label, then takes it off and adds it again.
  const unbriefable = fb.reasons.length === 0 && fb.items.length > 0 ? feedbackProblem(fb.items) : null;
  // The way out first: the dry run cuts a reason at 300 characters, and the walk's reason can be long.
  if (unbriefable) reasons.push(`its feedback can't be handed to a round (edit the item, then take agent-rework off and add it again): ${unbriefable}`);
  // A live claim the runner holds for another of its published PRs, next door, holds nothing: rounds run one at a time,
  // so that PR isn't changing meanwhile (the maintainer's call, review pass 3). The answer names no claim's id, so such a
  // claim is the runner key's, live, on a neighbour whose published run the records keep with its token, its PR open.
  // No other run of the runner's can hold a claim there meanwhile: live-run.ts `heldAfterStepZero` refuses a run on a
  // ticket whose earlier record still keeps its claim's token (review pass 4 named it). A fresh run's neighbour check
  // narrows its read the same way (near.ts, SMD-5415): the runner's own claim on a published run holds nothing next
  // door, a round's included, since the runner's lock runs one run or round at a time.
  const runnersOwn = (key: string, c: NeighbourClaim): boolean => {
    if (rules.runnerHolder === null || c.holder !== rules.runnerHolder || c.state !== "live" || c.piece !== null) return false;
    const there = facts.published(key);
    // Its PR still open as GitHub answered: one merged or closed but not yet settled by step 0 has just changed main, or
    // is about to be released (review pass 5).
    return !("unreadable" in there) && there.length === 1 && there[0].tokenKept && there[0].prOpen === true;
  };
  const near = reasons.length
    ? { reasons: [], notes: [] }
    : neighbourReasons(t.identifier, {
        ...own,
        neighbours: (id) => {
          const read = facts.neighbours?.(id) ?? { notRun: "the neighbours were not read" };
          if ("notRun" in read) return read;
          return { ...read, neighbours: read.neighbours.map((n) => ({ ...n, claims: n.claims.filter((c) => !runnersOwn(n.key, c)) })).filter((n) => n.claims.length > 0) };
        },
      });
  return { reasons: [...reasons, ...near.reasons], notes: near.notes, pr: run.pr, items: fb.items, since: Number.isFinite(since) ? sinceAt : null, run, lastAdd: head.lastAdd };
}

/**
 * Every rework ticket's verdict, in the order a round would consider them: by priority, then age. The first that passes
 * is the one a round would take; each later one that passes is skipped for that alone. These verdicts are the dry run's
 * to show: no tick takes one until SMD-5328 wires in the round SMD-5327 builds.
 */
export function selectRework(tickets: Ticket[], facts: ReworkFacts, rules: ReworkRules): ReworkVerdict[] {
  let taken: string | null = null;
  return [...tickets].sort(byPriorityThenAge).map((t) => {
    const r = reworkReasons(t, facts, rules);
    const reasons = [...r.reasons];
    if (reasons.length === 0 && taken !== null) reasons.push(takenFirst(taken));
    const take = reasons.length === 0;
    if (take) taken = t.identifier;
    const count = (k: FeedbackItem["kind"]): number => r.items.filter((i) => i.kind === k).length;
    // Counted only where a round would be handed it: taken, or held by the ticket taken first alone (review pass 4).
    const handed = r.reasons.length === 0 && r.items.length > 0;
    return { identifier: t.identifier, title: t.title, take, reasons, notes: r.notes, pr: r.pr, feedback: handed ? { comments: count("comment"), reviews: count("review"), lines: count("line") } : null };
  });
}
