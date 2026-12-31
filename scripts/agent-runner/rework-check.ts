/**
 * rework-check.ts — the offline self-check of SMD-5325's rework rule (rework.ts) on fixtures. No key, no
 * network, no disk. CI runs it (`bun scripts/agent-runner/rework-check.ts --self-check`).
 *
 *   bun scripts/agent-runner/rework-check.ts --self-check
 */

import { actsSinceAdd, FEEDBACK_BOUNDS, feedbackFor, labelProof, lastAddWrittenOf, reworkReasons, selectRework, takenFeedbackChanged, type FeedbackItem, type PrFeedback, type PublishedRun, type ReworkFacts, type ReworkRules } from "./rework.ts";
import type { HistoryEntry, Ticket } from "./select.ts";

const MAINTAINER = "11111111-2222-3333-4444-555555555555";
const OTHER = "99999999-8888-7777-6666-555555555555";
const LOGIN = "MHarris-SgyMd";
const BOT = "ob1-agent-runner[bot]";
const RULES: ReworkRules = { reworkLabelId: "L-rework", readyLabelId: "L-ready", handedBackLabelId: "L-handed", maintainerId: MAINTAINER, maintainerLogin: LOGIN, botLogins: [BOT], rounds: 2, runnerHolder: "agent-runner" };

/** A history entry at `iso` by `actor` adding `labels`. */
const add = (iso: string, labels: string[], actor: string | null = MAINTAINER, more: Partial<HistoryEntry> = {}): HistoryEntry => ({ createdAt: iso, updatedAt: iso, actorId: actor, botActor: null, addedLabelIds: labels, updatedDescription: false, titleChanged: false, ...more });

/** A published rework ticket: In Progress, labelled agent-ready (from its publish) and agent-rework (at 12:00). */
const ticket = (id: string, more: Partial<Ticket> = {}): Ticket => ({
  identifier: id,
  title: `ticket ${id}`,
  // The rework board reads no description, so no text hash is held to anything here (SMD-5000 PR 2a).
  titleSha256: "",
  descriptionSha256: null,
  priority: 3,
  createdAt: "2026-12-01T00:00:00Z",
  stateType: "started",
  stateName: "In Progress",
  assigneeId: null,
  delegateId: null,
  labelIds: ["L-ready", "L-rework"],
  history: [add("2026-12-10T09:00:00Z", ["L-ready"]), add("2026-12-14T12:00:00Z", ["L-rework"])],
  historyComplete: true,
  blockers: [],
  blockersComplete: true,
  ...more,
});

/** Its published run: PR 100 from agent/smd-1-x, its claim's token kept, no rounds yet. */
const run = (more: Partial<PublishedRun> = {}): PublishedRun => ({ run: "r1", pr: 100, branch: "agent/smd-1-x", pushedHead: "a".repeat(40), claimId: "c-run", tokenKept: true, rounds: 0, lastReadAt: null, ciFailed: false, relabelOwed: false, prOpen: true, ...more });

/**
 * A piece of feedback by the maintainer at 11:00, after the PR opened (10:00) and before the label (12:00), with its
 * HTML as GitHub renders its Markdown unless the case gives one or its body is empty: a round's brief refuses an item
 * with a body and no HTML (SMD-5327 PR 2c-1).
 */
const item = (more: Partial<FeedbackItem> = {}): FeedbackItem => {
  const base: FeedbackItem = { kind: "comment", author: LOGIN, at: "2026-12-14T11:00:00Z", editedAt: null, body: "please fix the bound", reviewState: null, ...more };
  return "html" in more || base.body === "" ? base : { ...base, html: `<p dir="auto">${base.body}</p>` };
};

/** PR 100, the App's, open, opened at 10:00, with `items`. */
const pr = (items: FeedbackItem[], more: Partial<PrFeedback> = {}): PrFeedback => ({ number: 100, author: BOT, head: "agent/smd-1-x", headSha: "a".repeat(40), open: true, state: "OPEN", createdAt: "2026-12-14T10:00:00Z", items, events: [], complete: true, ...more });

/** Facts for one ticket SMD-1: its run, its PR's feedback, and nothing else on its work but the run's own. */
const facts = (o: { runs?: PublishedRun[] | { unreadable: string }; feedback?: PrFeedback | { unread: string }; more?: Partial<ReworkFacts> } = {}): ReworkFacts => ({
  branches: [{ name: "agent/smd-1-x", sha: "a".repeat(40) }],
  worktrees: [],
  openPrs: [{ number: 100, title: "[agent] ticket SMD-1 (SMD-1)", body: "", head: "agent/smd-1-x", author: BOT }],
  trustedAuthors: [LOGIN, BOT],
  claims: () => ({ claims: [{ id: "c-run", issue: "SMD-1", piece: null, holder: "agent-runner", label: "agent-runner agent/smd-1-x", state: "live", expiresAt: "2026-12-20T00:00:00Z" }], truncated: false }),
  prsOfBranch: (b) => (b === "agent/smd-1-x" ? { open: true, merged: false, closedHeads: [] } : null),
  neighbours: () => ({ known: true, neighbours: [] }),
  published: () => o.runs ?? [run()],
  feedback: () => o.feedback ?? pr([item()]),
  ...o.more,
});

/** Facts for SMD-1 and SMD-2, each with its own run, live claim and PR (100 and 200) from its own branch, and no other work. */
const twoRuns = (): ReworkFacts => {
  const f = facts({ more: { claims: (id) => ({ claims: [{ id: "c-run", issue: id, piece: null, holder: "agent-runner", label: null, state: "live", expiresAt: "x" }], truncated: false }), branches: [], openPrs: [] } });
  return { ...f, published: (id) => [run({ pr: id === "SMD-1" ? 100 : 200, branch: `agent/${id.toLowerCase()}-x` })], feedback: (n) => pr([item()], { number: n, head: n === 100 ? "agent/smd-1-x" : "agent/smd-2-x" }) };
};

export async function selfCheck(): Promise<number> {
  let passed = 0;
  let failed = 0;
  const ok = (cond: unknown, what: string): void => {
    if (cond) passed++;
    else failed++;
    console.log(`  ${cond ? "✓" : "✗"} ${what}`);
  };
  const section = async (name: string, body: () => void | Promise<void>): Promise<void> => {
    console.log(name);
    try {
      await body();
    } catch (e) {
      failed++;
      console.log(`  ✗ ${name}: it threw (${String((e as Error)?.stack ?? (e as Error)?.message ?? e).slice(0, 300)})`);
    }
  };
  const reasons = (t: Ticket, f: ReworkFacts = facts(), r: ReworkRules = RULES): string[] => reworkReasons(t, f, r).reasons;
  const has = (rs: string[], words: string): boolean => rs.some((r) => r.includes(words));

  await section("a labelled published ticket with the maintainer's feedback", () => {
    const r = reworkReasons(ticket("SMD-1"), facts(), RULES);
    ok(r.reasons.length === 0 && r.pr === 100 && r.items.length === 1, "is taken, its PR and its one piece of feedback with it");
    const v = selectRework([ticket("SMD-1")], facts(), RULES);
    ok(v.length === 1 && v[0].take && v[0].feedback?.comments === 1 && v[0].feedback.reviews === 0, "and selectRework takes it, the feedback counted, never quoted");
    ok(!JSON.stringify(v).includes("please fix the bound"), "no verdict carries the feedback's text");
  });

  await section("feedback a round's brief can't carry holds the ticket at selection, naming the item and the way out (SMD-5327 PR 2c-1)", () => {
    // The maintainer's call, 2026-12-22: refused here, where the dry run says why, with the label left on; the round's
    // own guard refuses it too (brief.ts `feedbackProblem`, run.ts `run`).
    const noHtml = reasons(ticket("SMD-1"), facts({ feedback: pr([item(), item({ body: "see the chart", html: null })]) }));
    ok(noHtml.length === 1 && noHtml[0].startsWith("its feedback can't be handed to a round (edit the item, then take agent-rework off and add it again): the maintainer's feedback R2 has no HTML"), `an item with no HTML from GitHub: held, the reason naming R2 and why, the way out first (${noHtml[0]?.slice(0, 160)})`);
    const math = reasons(ticket("SMD-1"), facts({ feedback: pr([item({ body: "$x$", html: "<p dir=\"auto\"><math-renderer>$x$</math-renderer></p>" })]) }));
    ok(math.length === 1 && math[0].includes("the maintainer's feedback R1 holds") && math[0].includes("math-renderer"), `an item the walk refuses (math GitHub draws): held, naming R1 and the walk's reason (${math[0]?.slice(0, 200)})`);
    const v = selectRework([ticket("SMD-1")], facts({ feedback: pr([item({ body: "see the chart", html: null })]) }), RULES);
    ok(v.length === 1 && !v[0].take && v[0].feedback === null && v[0].reasons[0]?.includes("R1 has no HTML"), "selectRework skips it with that reason, which the dry run prints (dry-run.ts `reworkLines`), and hands no feedback");
    ok(reasons(ticket("SMD-1"), facts({ feedback: pr([item(), item({ kind: "review", body: "", html: null, reviewState: "COMMENTED" })]) })).length === 0, "an item with an empty body needs no HTML, as the brief reads it: taken");
  });

  await section("the label's proof (agent-ready's rule, for agent-rework)", () => {
    ok(has(reasons(ticket("SMD-1", { labelIds: ["L-ready"] })), "not labelled agent-rework"), "a ticket without agent-rework is skipped");
    ok(has(reasons(ticket("SMD-1", { history: [add("2026-12-10T09:00:00Z", ["L-ready"]), add("2026-12-14T12:00:00Z", ["L-rework"], OTHER)] })), "agent-rework was added by"), "agent-rework added by another user is refused");
    ok(has(reasons(ticket("SMD-1", { history: [add("2026-12-10T09:00:00Z", ["L-ready"]), add("2026-12-14T12:00:00Z", ["L-rework"], null)] })), "an integration or automation"), "agent-rework added by an integration is refused");
    ok(has(reasons(ticket("SMD-1", { history: [add("2026-12-10T09:00:00Z", ["L-ready"]), add("2026-12-14T12:00:00Z", ["L-rework"], MAINTAINER, { botActor: "an assistant" })] })), "through an assistant"), "agent-rework added through a bot for the maintainer is refused");
    ok(has(reasons(ticket("SMD-1", { history: [...ticket("SMD-1").history, add("2026-12-14T12:30:00Z", [], MAINTAINER, { updatedDescription: true })] })), "description changed"), "a description edit after agent-rework voids it");
    ok(has(reasons(ticket("SMD-1", { history: [...ticket("SMD-1").history, add("2026-12-14T12:30:00Z", [], OTHER, { titleChanged: true })] })), "title changed"), "a title edit after it, by anyone, voids it");
    ok(has(reasons(ticket("SMD-1", { history: [add("2026-12-10T09:00:00Z", ["L-ready"])] })), "shows no one adding agent-rework"), "a label with no add in the history is refused");
    ok(has(reasons(ticket("SMD-1", { historyComplete: false })), "can't be checked whole"), "a history read short is refused");
    // labelProof read agent-ready as select.ts's labelReasons did, until SMD-5000 PR 2a moved the ready rule onto an
    // approval in the brain: on any label it still names an add by another and a text edit after it.
    const t = ticket("SMD-9", { history: [add("2026-12-10T09:00:00Z", ["L-ready"], OTHER), add("2026-12-10T10:00:00Z", [], OTHER, { titleChanged: true })] });
    const proof = labelProof(t, "L-ready", "agent-ready", MAINTAINER).reasons;
    ok(proof.length === 2 && proof.some((p) => p.includes("not the maintainer")) && proof.some((p) => p.includes("title changed")), "labelProof, on any label, names an add by another and a title edit after it");
  });

  await section("agent-ready and agent-handed-back", () => {
    ok(has(reasons(ticket("SMD-1", { labelIds: ["L-rework"] })), "not labelled agent-ready"), "a ticket whose agent-ready is gone, with no handed-back, is skipped");
    const ciPair = { labelIds: ["L-rework", "L-handed"], history: [add("2026-12-10T09:00:00Z", ["L-ready"]), add("2026-12-13T09:00:00Z", ["L-handed"]), add("2026-12-14T12:00:00Z", ["L-rework"])] };
    ok(reasons(ticket("SMD-1", ciPair), facts({ runs: [run({ ciFailed: true })] })).length === 0, "the pair a CI failure's relabel leaves, before agent-rework, is taken");
    ok(has(reasons(ticket("SMD-1", ciPair), facts({ runs: [run({ ciFailed: false })] })), "other than a CI failure"), "the same pair with no CI failure recorded is skipped");
    const after = { ...ciPair, history: [add("2026-12-10T09:00:00Z", ["L-ready"]), add("2026-12-14T12:00:00Z", ["L-rework"]), add("2026-12-14T13:00:00Z", ["L-handed"])] };
    ok(has(reasons(ticket("SMD-1", after), facts({ runs: [run({ ciFailed: true })] })), "added after agent-rework"), "a handed-back added after agent-rework is skipped");
    ok(has(reasons(ticket("SMD-1", { labelIds: ["L-ready", "L-rework", "L-handed"] })), "both agent-ready and agent-handed-back"), "both ready and handed-back is skipped");
    // The runner's own key puts agent-ready on: by the label mirror while the ticket is in Backlog (mirror.ts, through
    // board.ts setReadyLabel, SMD-5000 PR 2b), or by its move to In Progress (board.ts moveToInProgress, SMD-5000 PR 2a),
    // as its own user or an app. Only its order before agent-rework is read (review pass 11).
    const byRunner = [add("2026-12-10T09:00:00Z", ["L-ready"], "U-runner"), add("2026-12-10T09:00:00Z", ["L-ready"], null, { botActor: "agent-runner" })];
    ok(byRunner.every((ready) => reasons(ticket("SMD-1", { history: [ready, add("2026-12-14T12:00:00Z", ["L-rework"])] })).length === 0), "agent-ready added by the runner, its own user or an app, then agent-rework by the maintainer, is taken");
  });

  await section("the board", () => {
    ok(has(reasons(ticket("SMD-1", { stateType: "backlog", stateName: "Backlog" })), "not In Progress"), "a ticket not In Progress is skipped");
    ok(has(reasons(ticket("SMD-1", { assigneeId: OTHER })), "assigned"), "an assigned one is skipped");
    ok(has(reasons(ticket("SMD-1", { delegateId: "agent" })), "delegated"), "a delegated one is skipped");
    ok(has(reasons(ticket("SMD-1", { blockers: [{ identifier: "SMD-2", stateType: "started" }] })), "blocked by SMD-2"), "a blocked one is skipped");
  });

  await section("the published run", () => {
    ok(has(reasons(ticket("SMD-1"), facts({ runs: [] })), "no published run"), "a ticket with no published run is skipped");
    ok(has(reasons(ticket("SMD-1"), facts({ runs: [run(), run({ run: "r2" })] })), "2 published runs"), "two published runs are skipped");
    ok(has(reasons(ticket("SMD-1"), facts({ runs: { unreadable: "EACCES" } })), "records can't be read"), "records that can't be read hold it");
    ok(has(reasons(ticket("SMD-1"), facts({ runs: [run({ tokenKept: false })] })), "no longer keeps its claim's token"), "a run whose record no longer keeps the claim's token is skipped");
    ok(has(reasons(ticket("SMD-1"), facts({ runs: [run({ rounds: 2 })] })), "the most limits.reworkRounds allows"), "a PR at 2 rounds is skipped");
    ok(reasons(ticket("SMD-1"), facts({ runs: [run({ rounds: 1 })] })).length === 0, "one at 1 round is taken");
    ok(has(reasons(ticket("SMD-1"), facts(), { ...RULES, rounds: 0 }), "rework is off"), "limits.reworkRounds 0 turns rework off");
  });

  await section("the PR", () => {
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item()], { author: "someone" }) })), "not the runner's App"), "a PR the App didn't open is skipped");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item()], { author: "ob1-agent-runner" }) })), "not the runner's App"), "a user whose login is the App's slug is not the App: the feedback read names the App's Bot <slug>[bot] (PR 2 review pass 8)");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item()], { open: false }) })), "is not open"), "a closed PR is skipped");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item()], { head: "agent/smd-1-y" }) })), "not the run's branch"), "a PR from another branch is skipped");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: { unread: "no read token" } })), "no read token"), "feedback that can't be read (no read token) holds it, saying why");
  });

  await section("nobody's work, counting none of the run's own", () => {
    ok(reasons(ticket("SMD-1")).length === 0, "the run's own branch, PR and live claim hold nothing");
    const otherClaim = facts({ more: { claims: () => ({ claims: [{ id: "c-run", issue: "SMD-1", piece: null, holder: "agent-runner", label: null, state: "live", expiresAt: "x" }, { id: "c-2", issue: "SMD-1", piece: null, holder: "claude-code", label: "me agent/x", state: "live", expiresAt: "2026-12-20T00:00:00Z" }], truncated: false }) } });
    ok(has(reasons(ticket("SMD-1"), otherClaim), "a live claim by claude-code"), "another claim on it holds it");
    const otherBranch = facts({ more: { branches: [{ name: "agent/smd-1-x", sha: "a".repeat(40) }, { name: "me/smd-1-fix", sha: "b".repeat(40) }] } });
    ok(has(reasons(ticket("SMD-1"), otherBranch), "me/smd-1-fix"), "another branch naming it holds it");
    const otherPr = facts({ more: { openPrs: [{ number: 100, title: "x (SMD-1)", body: "", head: "agent/smd-1-x", author: BOT }, { number: 101, title: "fix SMD-1", body: "", head: "me/fix", author: "someone" }] } });
    ok(has(reasons(ticket("SMD-1"), otherPr), "open PR 101"), "another open PR naming it holds it");
    const near = facts({ more: { neighbours: () => ({ known: true, neighbours: [{ key: "SMD-2", relation: "relates_to", via: null, claims: [{ holder: "x", piece: null, state: "live", expiresAt: "y" }] }] }) } });
    ok(has(reasons(ticket("SMD-1"), near), "its neighbour SMD-2"), "a live claim next door holds it");
  });

  await section("the feedback", () => {
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item({ author: "someone-else" })]) })), "no feedback from the maintainer"), "feedback from another login is never read");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item({ author: BOT })]) })), "no feedback from the maintainer"), "nor the App's own comments");
    ok(reasons(ticket("SMD-1"), facts({ feedback: pr([item({ author: "mharris-sgymd" })]) })).length === 0, "the maintainer's login matches whatever its case");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item(), item({ editedAt: "2026-12-14T12:30:00Z" })]) })), "edited 1 piece(s) of feedback after agent-rework"), "a comment edited after the label voids it");
    ok(reasons(ticket("SMD-1"), facts({ feedback: pr([item({ editedAt: "2026-12-14T11:30:00Z" })]) })).length === 0, "one edited before the label stands");
    // SMD-5327 PR 2b review pass 4 (the maintainer's call, replacing pass 3's): the label vouches up to its add's own
    // time (12:00). Its entry, written again at 13:00, may hold a change Linear folded in, a re-add or not, so the
    // maintainer's feedback made or edited from 12:00 to 13:00 holds the ticket, never vouched for.
    const FOLDED = "where Linear may have folded in another change: take agent-rework off and add it again a few minutes after your last change to the ticket, so Linear writes a new entry; a re-add folded into the same entry keeps the hold";
    const rewritten = ticket("SMD-1", { history: [add("2026-12-10T09:00:00Z", ["L-ready"]), add("2026-12-14T12:00:00Z", ["L-rework"], MAINTAINER, { updatedAt: "2026-12-14T13:00:00Z" })] });
    const between = selectRework([rewritten], facts({ feedback: pr([item(), item({ at: "2026-12-14T12:30:00Z", body: "and the docs" })]) }), RULES)[0];
    ok(!between.take && between.reasons.some((r) => r.includes("1 piece(s) of the maintainer's feedback made or edited after agent-rework's add (2026-12-14T12:00:00.000Z) and by its entry's latest write (2026-12-14T13:00:00.000Z), ") && r.endsWith(FOLDED)) && between.feedback === null, `a comment made after the add (12:00) and before its entry's last write (13:00) holds the ticket, the reason naming both times and how to get out: a new entry, since a re-add folded into the same one keeps the hold (review pass 5; ${JSON.stringify(between.reasons)})`);
    // Review pass 5: the span's end is inclusive; only what the window would count holds (made after `since`, with a
    // body).
    ok(has(reasons(rewritten, facts({ feedback: pr([item(), item({ at: "2026-12-14T13:00:00Z", body: "at the write" })]) })), FOLDED), "a comment made exactly at the entry's latest write holds the ticket: the span's end is in it");
    // Review pass 12: the span's start is not in it. SMD-5327 PR 2c-3b review pass 2 (the maintainer's call of
    // 2026-12-30, "Fix it here"): a comment GitHub writes at the add's own second (12:00:00) may be just after the add,
    // so it is neither the window's nor the fold's: it holds the ticket, its side of the add unknown, with no fold reason.
    const atAdd = feedbackFor(pr([item({ at: "2026-12-14T12:00:00Z", body: "at the add" })]), RULES, Date.parse("2026-12-14T10:00:00Z"), Date.parse("2026-12-14T12:00:00Z"), Date.parse("2026-12-14T13:00:00Z"));
    const atAddHeld = reasons(rewritten, facts({ feedback: pr([item({ at: "2026-12-14T12:00:00Z", body: "at the add" })]) }));
    ok(atAdd.reasons.length === 1 && atAdd.reasons[0].startsWith("1 piece(s) of the maintainer's feedback made or edited in the same second as agent-rework's add (2026-12-14T12:00:00.000Z)") && atAdd.reasons[0].endsWith("take agent-rework off and add it again, so its add falls in a later second") && atAdd.items.length === 0 && atAddHeld.length === 1 && !has(atAddHeld, FOLDED), `a comment made in agent-rework's add's own second holds the ticket, naming the way out, with no fold reason (${JSON.stringify(atAdd.reasons)})`);
    ok(reasons(rewritten, facts({ feedback: pr([item(), item({ at: "2026-12-14T09:00:00Z", editedAt: "2026-12-14T12:30:00Z" })]) })).length === 0, "a comment made before the window's start (the PR's opening, 10:00) and edited in the span holds nothing: it is no round's, so its edits void nothing");
    // SMD-5327 PR 2c-3b: a review that only comments, since an approval after the add now holds the ticket on its own
    // (the maintainer's call, 2026-12-30, "Hold at selection too"; its rows below).
    ok(reasons(rewritten, facts({ feedback: pr([item(), item({ kind: "review", body: "", reviewState: "COMMENTED", at: "2026-12-14T12:30:00Z" })]) })).length === 0, "a review with an empty body in the span holds nothing, as the window counts no empty-bodied review");
    ok(has(reasons(rewritten, facts({ feedback: pr([item({ editedAt: "2026-12-14T12:30:00Z" })]) })), FOLDED), "and so does an edit made there");
    const after = reasons(rewritten, facts({ feedback: pr([item({ editedAt: "2026-12-14T13:30:00Z" })]) }));
    ok(has(after, "edited 1 piece(s) of feedback after agent-rework") && !has(after, FOLDED), "an edit after that last write voids the label, as any edit after the add, and is no fold");
    ok(reasons(rewritten, facts({ feedback: pr([item(), item({ at: "2026-12-14T13:30:00Z", body: "for the next round" })]) })).length === 0, "a comment after that last write is the next round's, and holds nothing");
    ok(!has(reasons(ticket("SMD-1"), facts({ feedback: pr([item(), item({ at: "2026-12-14T12:30:00Z" })]) })), FOLDED), "with the entry never written again, a comment after the add folds into nothing");
    // Review pass 4: an older add of the label written after the last one moves the span's end too.
    const olderRewritten = ticket("SMD-1", { history: [add("2026-12-10T09:00:00Z", ["L-ready"]), add("2026-12-14T08:00:00Z", ["L-rework"], MAINTAINER, { updatedAt: "2026-12-14T13:00:00Z" }), add("2026-12-14T12:00:00Z", ["L-rework"])] });
    ok(lastAddWrittenOf(olderRewritten, "L-rework") === Date.parse("2026-12-14T13:00:00Z"), "an older add (08:00) written at 13:00, the last add at 12:00: the folded span ends at 13:00");
    ok(has(reasons(olderRewritten, facts({ feedback: pr([item(), item({ at: "2026-12-14T12:30:00Z" })]) })), FOLDED), "so a comment at 12:30 there holds the ticket");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item({ at: "2026-12-14T09:00:00Z" })]) })), "no feedback from the maintainer since"), "feedback from before the PR opened is not this round's");
    ok(has(reasons(ticket("SMD-1"), facts({ runs: [run({ lastReadAt: "2026-12-14T11:30:00Z" })] })), "no feedback from the maintainer since the last landed round's window ended (or the PR opened) and up to agent-rework's last add"), "nor from before the last landed round's window ended, the reason saying so in its words since PR 2d");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item({ at: "2026-12-14T12:30:00Z" })]) })), "no feedback from the maintainer since"), "feedback after the label's last add is not vouched for");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item({ kind: "review", at: null, reviewState: "PENDING" })]) })), "no feedback"), "a review not submitted is left out");
    const lines = pr([item({ kind: "review", body: "", reviewState: "COMMENTED" }), item({ kind: "line", body: "off by one here", path: "a.ts", line: 3 })]);
    const v = selectRework([ticket("SMD-1")], facts({ feedback: lines }), RULES)[0];
    ok(v.take && v.feedback?.lines === 1 && v.feedback.reviews === 0, "a review with an empty body counts by its line comments alone");
    const asked = pr([item(), item({ kind: "review", reviewState: "CHANGES_REQUESTED", author: "someone" })]);
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: asked })), "a review requests changes"), "a review requesting changes, by anyone, holds it: step 0 hands the PR over");
    const askedThenOk = pr([item(), item({ kind: "review", reviewState: "CHANGES_REQUESTED", author: "someone" }), item({ kind: "review", reviewState: "APPROVED", author: "someone", at: "2026-12-14T11:30:00Z" })]);
    ok(reasons(ticket("SMD-1"), facts({ feedback: askedThenOk })).length === 0, "unless that reviewer's latest review no longer does");
    ok(reasons(ticket("SMD-1"), facts({ feedback: pr([item(), item({ kind: "review", reviewState: "CHANGES_REQUESTED", author: BOT })]) })).length === 0, "the App's own review never counts");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item()], { complete: false }) })), "more feedback than the read takes"), "a PR with more feedback than the read takes holds it");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr(Array.from({ length: FEEDBACK_BOUNDS.items + 1 }, () => item())) })), "past the 50"), "more items than the bound hold it");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item({ body: "x".repeat(FEEDBACK_BOUNDS.itemChars + 1) })]) })), "past 10000 characters"), "an item past its length bound holds it");
    ok(has(reasons(ticket("SMD-1"), facts(), { ...RULES, maintainerLogin: null }), "names no maintainerGithubLogin"), "with no maintainer login configured, no ticket is taken");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item({ at: "not a time" })]) })), "can't place"), "a time that can't be read holds it");
    const fb = feedbackFor(pr([item(), item({ author: "x" })]), RULES, Date.parse("2026-12-14T10:00:00Z"), Date.parse("2026-12-14T12:00:00Z"));
    ok(fb.items.length === 1 && fb.items[0].author === LOGIN, "feedbackFor hands over the maintainer's items alone");
  });

  await section("review pass 1", () => {
    const pendingLine = pr([item(), item({ kind: "line", at: null, body: "draft", path: "a.ts", line: 1 })]);
    const v = selectRework([ticket("SMD-1")], facts({ feedback: pendingLine }), RULES)[0];
    ok(v.take && v.feedback?.comments === 1 && v.feedback.lines === 0, "a line comment drafted in a review not yet submitted (no time) is left out, not read as a time the read can't place");
    const afterEdit = pr([item(), item({ at: "2026-12-14T12:10:00Z", editedAt: "2026-12-14T12:15:00Z", body: "picking this up later" })]);
    ok(reasons(ticket("SMD-1"), facts({ feedback: afterEdit })).length === 0, "a comment written after the label and then edited voids nothing: no round reads it");
    const oldEdit = pr([item(), item({ at: "2026-12-14T09:00:00Z", editedAt: "2026-12-14T12:30:00Z", body: "an earlier round's note" })]);
    ok(reasons(ticket("SMD-1"), facts({ feedback: oldEdit })).length === 0, "nor does one from before the window, edited after the label");
    let reads = 0;
    const counted = (f: ReworkFacts): ReworkFacts => ({ ...f, feedback: (n) => { reads++; return f.feedback(n); } });
    reasons(ticket("SMD-1"), counted(facts({ runs: [run({ rounds: 2 })] })));
    reasons(ticket("SMD-1"), counted(facts({ runs: [run({ tokenKept: false })] })));
    reasons(ticket("SMD-1"), counted(facts()), { ...RULES, rounds: 0 });
    reasons(ticket("SMD-1"), counted(facts()), { ...RULES, maintainerLogin: null });
    ok(reads === 0, "a ticket already held (the cap, no token, rework off, no login) makes no read of GitHub");
    reasons(ticket("SMD-1"), counted(facts()));
    ok(reads === 1, "and one not held makes one");
    const unlabelled = reasons(ticket("SMD-1", { labelIds: ["L-ready"], history: [add("2026-12-10T09:00:00Z", ["L-ready"])] }));
    ok(has(unlabelled, "not labelled agent-rework") && !has(unlabelled, "shows no one adding") && !has(unlabelled, "add it again"), "a ticket without agent-rework is told only that, never to add again a label it never had");
    const removed = reasons(ticket("SMD-1", { labelIds: ["L-ready"], history: [add("2026-12-10T09:00:00Z", ["L-ready"]), add("2026-12-12T09:00:00Z", ["L-rework"], OTHER)] }));
    ok(has(removed, "not labelled agent-rework") && !has(removed, "was added by"), "nor is an old add of a label no longer on it read for its voids");
    const pair = { labelIds: ["L-rework", "L-handed"], history: [add("2026-12-10T09:00:00Z", ["L-ready"]), add("2026-12-13T09:00:00Z", ["L-handed"]), add("2026-12-14T12:00:00Z", ["L-rework"])] };
    const two = reasons(ticket("SMD-1", pair), facts({ runs: [run({ ciFailed: true }), run({ run: "r2", ciFailed: true })] }));
    ok(has(two, "2 published runs") && !has(two, "other than a CI failure") && !has(two, "not labelled agent-ready"), "with two published runs, the CI pair is told the run count, not to relabel");
    const noRun = reasons(ticket("SMD-1", pair), facts({ runs: [] }));
    ok(has(noRun, "no published run") && !has(noRun, "agent-handed-back") && !has(noRun, "not labelled agent-ready"), "and with none, the same");
  });

  await section("review pass 2", () => {
    const local = facts({ more: { branches: [{ name: "agent/smd-1-x", sha: "a".repeat(40) }, { name: "agent/smd-1-x", sha: "c".repeat(40) }] } });
    const localReasons = reasons(ticket("SMD-1"), local);
    ok(has(localReasons, "someone pushed to its branch since") && !has(localReasons, "branch agent/smd-1-x"), "a copy of the run's branch at another commit (a person's unpushed work) holds it, said as a push, not as a branch with a PR open (PR 2 review pass 8)");
    const treeAtHead = facts({ more: { worktrees: [{ path: "/w/pr-100", branch: "agent/smd-1-x", sha: "a".repeat(40) }] } });
    ok(has(reasons(ticket("SMD-1"), treeAtHead), "worktree /w/pr-100"), "a worktree on the run's branch at the PR's head (a checkout to read it) holds it too, named: no worktree is the run's own (PR 2 review pass 4, the maintainer's rule)");
    const treeAhead = facts({ more: { worktrees: [{ path: "/w/pr-100", branch: "agent/smd-1-x", sha: "c".repeat(40) }] } });
    ok(has(reasons(ticket("SMD-1"), treeAhead), "worktree /w/pr-100"), "one at another commit holds it");
    const badTime = pr([item(), item({ kind: "review", reviewState: "APPROVED", author: "x", at: "not a time" }), item({ kind: "review", reviewState: "CHANGES_REQUESTED", author: "x", at: "2026-12-14T11:30:00Z" })]);
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: badTime })), "can't be told"), "a review whose time can't be read holds it, not left to order the latest by chance");
    const claimAs = (state: string | null): ReworkFacts => facts({ more: { claims: () => ({ claims: state === null ? [] : [{ id: "c-run", issue: "SMD-1", piece: null, holder: "agent-runner", label: null, state, expiresAt: "x" }], truncated: false }) } });
    ok(has(reasons(ticket("SMD-1"), claimAs("lapsed")), "is lapsed, not live"), "the run's own claim lapsed holds it");
    ok(has(reasons(ticket("SMD-1"), claimAs("released")), "is released, not live"), "the run's own claim released holds it");
    ok(has(reasons(ticket("SMD-1"), claimAs(null)), "not among the ticket's claims"), "the run's own claim gone from the brain holds it");
    ok(has(reasons(ticket("SMD-1"), facts({ runs: [run({ relabelOwed: true, ciFailed: true })] })), "still owes a relabel"), "a relabel for a person still owed holds it");
  });

  await section("review pass 3", () => {
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item({ author: BOT })]) }), { ...RULES, maintainerLogin: BOT }), "no feedback from the maintainer"), "the App's own comments never count, even under a login configured as the maintainer's by mistake");
    const handedOnly = reasons(ticket("SMD-1", { labelIds: ["L-handed"], history: [add("2026-12-10T09:00:00Z", ["L-ready"]), add("2026-12-13T09:00:00Z", ["L-handed"])] }), facts({ runs: [run({ ciFailed: true })] }));
    ok(has(handedOnly, "not labelled agent-rework") && !has(handedOnly, "can't be read") && !has(handedOnly, "agent-handed-back"), "a ticket handed back for a CI failure, without agent-rework, is told only that it lacks agent-rework");
    const nextDoor = (holder: string, published: boolean): ReworkFacts => {
      const f = facts({ more: { neighbours: () => ({ known: true, neighbours: [{ key: "SMD-2", relation: "relates_to", via: null, claims: [{ holder, piece: null, state: "live", expiresAt: "y" }] }] }) } });
      return { ...f, published: (id) => (id === "SMD-1" ? [run()] : published ? [run({ run: "r2", pr: 200, branch: "agent/smd-2-x", claimId: "c-2" })] : []) };
    };
    ok(reasons(ticket("SMD-1"), nextDoor("agent-runner", true)).length === 0, "the runner's own live claim on another of its published PRs, next door, holds nothing (the maintainer's call)");
    ok(has(reasons(ticket("SMD-1"), nextDoor("agent-runner", false)), "its neighbour SMD-2"), "the runner's claim next door with no published run there (a run under way) holds it");
    ok(has(reasons(ticket("SMD-1"), nextDoor("claude-code", true)), "its neighbour SMD-2"), "another holder's claim next door holds it");
    ok(has(reasons(ticket("SMD-1"), nextDoor("agent-runner", true), { ...RULES, runnerHolder: null }), "its neighbour SMD-2"), "with the runner's key name unknown, every claim next door holds it");
  });

  await section("review pass 4", () => {
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item()], { headSha: "d".repeat(40) }) })), "not the commit the runner last pushed"), "a PR whose head someone else pushed is held, not built over");
    const pushedOver = facts({ feedback: pr([item()], { headSha: "d".repeat(40) }), more: { branches: [{ name: "agent/smd-1-x", sha: "d".repeat(40) }] } });
    ok(has(reasons(ticket("SMD-1"), pushedOver), "someone pushed to its branch since (its tip is not the commit the runner last pushed, aaaaaaaaa)"), "even when the branch on GitHub is at that head: the branch at another commit than the runner's push holds it before any read, said as a push (PR 2 review passes 7, 8)");
    const alsoOther = facts({ more: { branches: [{ name: "agent/smd-1-x", sha: "d".repeat(40) }, { name: "michaelharris/smd-1-fix", sha: "e".repeat(40) }] } });
    const otherReasons = reasons(ticket("SMD-1"), alsoOther);
    ok(has(otherReasons, "someone pushed") && has(otherReasons, "branch michaelharris/smd-1-fix") && !has(otherReasons, "branch agent/smd-1-x"), "another branch naming the ticket still counts as work; only the run's own is said as a push (PR 2 review pass 8)");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item({ kind: "review", reviewState: "DISMISSED" })]) })), "no feedback from the maintainer"), "a review the maintainer dismissed is no feedback");
    const voided = selectRework([ticket("SMD-1")], facts({ feedback: pr([item(), item({ editedAt: "2026-12-14T12:30:00Z" })]) }), RULES)[0];
    ok(!voided.take && voided.feedback === null, "a held verdict shows no feedback counts: no round would be handed it");
    const second = selectRework([ticket("SMD-1", { priority: 3 }), ticket("SMD-2", { priority: 2 })], twoRuns(), RULES);
    ok(second[1].feedback?.comments === 1, "one held by the ticket taken first alone still shows what it would be handed");
    const emoji = String.fromCodePoint(0x1f600);
    ok(reasons(ticket("SMD-1"), facts({ feedback: pr([item({ body: emoji.repeat(FEEDBACK_BOUNDS.itemChars) })]) })).length === 0, "the length bounds count characters: an emoji is one, not two UTF-16 units");
  });

  await section("review pass 5", () => {
    const dismissedLines = pr([item(), item({ kind: "review", reviewState: "DISMISSED", body: "rename X" }), item({ kind: "line", reviewState: "DISMISSED", body: "off by one here", path: "a.ts", line: 3 })]);
    const v = selectRework([ticket("SMD-1")], facts({ feedback: dismissedLines }), RULES)[0];
    ok(v.take && v.feedback?.comments === 1 && v.feedback.lines === 0 && v.feedback.reviews === 0, "a dismissed review's line comments are withdrawn with it");
    const hiddenAsk = pr([item(), item({ kind: "review", reviewState: "CHANGES_REQUESTED", body: "hidden ask", hidden: true, at: "2026-12-14T11:30:00Z" })]);
    const held = feedbackFor(hiddenAsk, RULES, Date.parse("2026-12-14T10:00:00Z"), Date.parse("2026-12-14T12:00:00Z"));
    ok(held.reasons.some((r) => r.includes("requests changes")) && !held.items.some((i) => i.body === "hidden ask") && held.items.length === 1, "a hidden review requesting changes, the reviewer's latest, still holds it (step 0 hands over), and its body is no feedback (PR 2 review pass 4)");
    const ghost = feedbackFor(pr([item(), item({ kind: "review", reviewState: "CHANGES_REQUESTED", author: "", body: "", at: "2026-12-14T11:30:00Z" })]), RULES, Date.parse("2026-12-14T10:00:00Z"), Date.parse("2026-12-14T12:00:00Z"));
    ok(ghost.reasons.length === 0 && ghost.items.length === 1, "a review requesting changes by a deleted account (no login) holds nothing, as step 0 skips one with no user (PR 2 review pass 6)");
    // PR 2 review pass 7: what needs no read of GitHub holds a ticket before its feedback is read.
    let feedbackReads = 0;
    const counted = (more: Partial<ReworkFacts>, runs?: PublishedRun[]): ReworkFacts => facts({ runs, more: { feedback: () => (feedbackReads++, pr([item()])), ...more } });
    const byTree = reasons(ticket("SMD-1"), counted({ worktrees: [{ path: "/w/pr-100", branch: "agent/smd-1-x", sha: "a".repeat(40) }] }));
    ok(has(byTree, "worktree /w/pr-100") && feedbackReads === 0, "a ticket a worktree on its branch holds makes no feedback read (PR 2 review pass 7)");
    const noHead = reasons(ticket("SMD-1"), counted({}, [run({ pushedHead: "" })]));
    ok(noHead.join() === "its published run's record (r1) names no pushed head it can read (none written, or a round's entry unreadable), so whose push its PR's head is can't be told" && feedbackReads === 0, "a published record with no head is held for that, before any read (PR 2 review pass 7)");
    const odd = reasons(ticket("SMD-1"), facts({ runs: [run({ tokenKept: false, tokenOdd: true })] }));
    ok(odd.join() === "its published run's (r1) claim's token can't be read: its path is there but isn't a file" && has(reasons(ticket("SMD-1"), facts({ runs: [run({ tokenKept: false })] })), "no longer keeps its claim's token"), "a token path that is there but isn't a file is said as unreadable, a gone one as gone (PR 2 review pass 8)");
    const during = facts({ runs: [run({ lastReadAt: "2026-12-14T11:30:00Z" })], feedback: pr([item({ at: "2026-12-14T11:45:00Z" })]) });
    ok(reasons(ticket("SMD-1"), during).length === 0, "feedback written while a round worked (after it read, before its push) is the next round's");
    const cut = { labelIds: ["L-rework", "L-handed"], historyComplete: false, history: [add("2026-12-13T09:00:00Z", ["L-handed"]), add("2026-12-14T12:00:00Z", ["L-rework"])] };
    const cr = reasons(ticket("SMD-1", cut), facts({ runs: [run({ ciFailed: true })] }));
    ok(has(cr, "can't be checked whole") && !has(cr, "agent-handed-back was added can't be read"), "a rework proof cut short says that alone, not that agent-handed-back can't be placed");
    const putBack = { history: [add("2026-12-10T09:00:00Z", ["L-ready"]), add("2026-12-14T12:00:00Z", ["L-rework"]), add("2026-12-14T13:00:00Z", ["L-ready"])] };
    ok(has(reasons(ticket("SMD-1", putBack)), "agent-ready was added after agent-rework"), "agent-ready added again after agent-rework (a hand-over put back) leaves agent-rework vouching for nothing");
    let claimReads = 0;
    const counting = facts();
    const once: ReworkFacts = { ...counting, claims: (id) => { if (id === "SMD-1") claimReads++; return counting.claims(id); } };
    reasons(ticket("SMD-1"), once);
    ok(claimReads === 1, "the ticket's claims are read once, the own-claim check and the work checks reading one answer");
    const near = (prOpen: boolean | null, tokenKept = true, piece: string | null = null): ReworkFacts => {
      const f = facts({ more: { neighbours: () => ({ known: true, neighbours: [{ key: "SMD-2", relation: "relates_to", via: null, claims: [{ holder: "agent-runner", piece, state: "live", expiresAt: "y" }] }] }) } });
      return { ...f, published: (id) => (id === "SMD-1" ? [run()] : [run({ run: "r2", pr: 200, branch: "agent/smd-2-x", claimId: "c-2", prOpen, tokenKept })]) };
    };
    ok(has(reasons(ticket("SMD-1"), near(false)), "its neighbour SMD-2") && has(reasons(ticket("SMD-1"), near(null)), "its neighbour SMD-2"), "the runner's claim next door whose PR merged or closed (or wasn't read) holds it");
    ok(has(reasons(ticket("SMD-1"), near(true, false)), "its neighbour SMD-2"), "one whose published record lost its token holds it");
    ok(has(reasons(ticket("SMD-1"), near(true, true, "PR 2")), "its neighbour SMD-2"), "a piece claim by the runner next door holds it");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr(Array.from({ length: 7 }, () => item({ body: "x".repeat(9_000) }))) })), "past the 60000 a round takes"), "feedback past the total bound holds it");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item()], { number: 101 }) })), "answered PR 101 for PR 100"), "a read answering another PR holds it");
    ok(has(reasons(ticket("SMD-1"), facts({ feedback: pr([item({ editedAt: "not a time" })]) })), "can't place"), "an edit time that can't be read holds it");
    ok(has(reasons(ticket("SMD-1", { blockersComplete: false })), "more relations"), "a ticket with more relations than read holds it");
    ok(has(reasons(ticket("SMD-1", { title: "x" + String.fromCodePoint(0x200b) })), "don't show"), "a title with a hidden character holds it");
    // SMD-5327 PR 2b review pass 9: the title is read as the brief reads a ticket (text.ts hiddenInTicket), as on main,
    // so an emoji with no selector or joiner is taken, and one holding either is held, as the brief would refuse it.
    ok(["Fix the \u{1F6A7} banner", "a \u{1F469}\u{1F3FD} wave", "Fix the \u{26A0} banner"].every((title) => reasons(ticket("SMD-1", { title })).length === 0), "a title with an emoji shown as one by default, a skin tone, or a text character with no selector is taken");
    ok(["a \u{1F468}\u{200D}\u{1F4BB} task", "step 1\u{FE0F}\u{20E3}", "Fix the \u{26A0}\u{FE0F} banner", "Fix\u{200D}it", "step 1\u{FE0F}"].every((title) => has(reasons(ticket("SMD-1", { title })), "don't show")), "a ZWJ sequence, a keycap, a text character's selector, a joiner after a letter, or a lone selector holds it, as the brief would refuse its ticket (review pass 9)");
    // Review pass 5: hiddenInTicket lets a tab and line breaks through, for a description; a title holding one is held,
    // as select.ts's board check holds a first run's.
    ok(["Fix\tit", "Fix\nit", "Fix\rit"].every((title) => has(reasons(ticket("SMD-1", { title })), "don't show")), "a title with a tab, a newline or a carriage return holds it");
    // Review pass 10 (the maintainer's call (a)): the title is read exactly as main read it, so U+1D159, U+16FE4 and a
    // lone surrogate, which main's HIDDEN_TEXT lets through, are taken; SMD-5580 holds them later.
    ok(["Fix\u{1D159}it", "Fix\u{16FE4}it", "Fix\uD800it", "Fix\uDFFF"].every((title) => reasons(ticket("SMD-1", { title })).length === 0), "a title with U+1D159, U+16FE4 or a lone surrogate is taken, as on main (review pass 10)");
  });

  await section("the order", () => {
    const v = selectRework([ticket("SMD-1", { priority: 3 }), ticket("SMD-2", { priority: 2 })], twoRuns(), RULES);
    ok(v[0].identifier === "SMD-2" && v[0].take && v[1].identifier === "SMD-1" && !v[1].take && v[1].reasons.length === 1 && v[1].reasons[0].includes("SMD-2 comes first"), "by priority: the higher is taken, the other skipped for that alone");
  });

  await section("acts on the PR since agent-rework's add (rework.ts `actsSinceAdd`; SMD-5327 PR 2c-3b)", () => {
    const ADD = Date.parse("2026-12-14T12:00:00Z");
    const approval = (more: Partial<FeedbackItem> = {}): FeedbackItem => item({ kind: "review", body: "", reviewState: "APPROVED", at: "2026-12-14T12:30:00Z", ...more });
    const acts = (items: FeedbackItem[], login: string | null = LOGIN, more: Partial<PrFeedback> = {}) => actsSinceAdd(pr(items, more), login, [BOT], ADD);
    // Review pass 1: GitHub's times are whole seconds, the add's Linear's milliseconds, so an act in the add's own second
    // can't be ordered against it (rows of the push's too, round-push-check.ts).
    const inSecond = (r: ReturnType<typeof acts>): boolean => r.reasons.length === 0 && r.unplaceable?.includes("in the same second as agent-rework's add (2026-12-14T12:00:00.000Z)") === true;
    ok(inSecond(acts([approval({ at: "2026-12-14T12:00:00Z" })])) && inSecond(acts([approval({ at: "2026-12-14T12:00:00.001Z" })])), "an approval in the add's own second, at its time or a millisecond after: unplaceable, its order against the add can't be told");
    ok(acts([approval({ at: "2026-12-14T12:00:01Z" })]).reasons.length === 1 && acts([approval({ at: "2026-12-14T12:00:01Z" })]).reasons[0].includes("approved by the maintainer since agent-rework's add") && acts([approval({ at: "2026-12-14T12:00:01Z" })]).unplaceable === null, "an approval one second after the add's second: an act (the boundary)");
    ok(acts([approval({ at: "2026-12-14T11:59:59Z" })]).reasons.length === 0 && acts([approval({ at: "2026-12-14T11:59:59Z" })]).unplaceable === null, "an approval one second before the add's second: before the add, none");
    const midAdd = actsSinceAdd(pr([approval({ at: "2026-12-14T12:00:00Z" })]), LOGIN, [BOT], Date.parse("2026-12-14T12:00:00.400Z"));
    ok(midAdd.reasons.length === 0 && midAdd.unplaceable?.includes("in the same second") === true, "an add at 12:00:00.400 and an approval GitHub writes as 12:00:00: unplaceable, though its written time is before the add");
    ok(acts([approval({ author: "a-stranger" })]).reasons.length === 0 && acts([approval({ author: LOGIN.toLowerCase() })]).reasons.length === 1, "a stranger's approval is ignored (\"the maintainer's login only\", 2026-12-29, item 2); the maintainer's, case aside, counts");
    ok(acts([approval({ reviewState: "DISMISSED" })]).reasons.length === 0 && acts([approval({ reviewState: "PENDING", at: null })]).reasons.length === 0 && actsSinceAdd(pr([approval({ author: BOT })]), BOT, [BOT], ADD).reasons.length === 0 && acts([approval({ reviewState: "COMMENTED" })]).reasons.length === 0, "an approval since dismissed (its state now), a pending review, the App's own under a login configured as the maintainer's, and a review that only comments: none counts");
    ok(acts([approval({ hidden: true })]).reasons.length === 1, "a hidden approval counts, as its verdict does");
    ok(acts([approval()], null).reasons.length === 0 && acts([approval({ at: "then" })]).unplaceable?.includes("approval") === true && acts([approval({ at: "then", author: "a-stranger" })]).unplaceable === null, "no login: no approval looked for; the maintainer's approval at a time that can't be read is unplaceable, a stranger's isn't read");
    const ev = (kind: "closed" | "reopened", at: string) => ({ kind, at, actor: "someone" });
    const reopened = acts([], LOGIN, { events: [ev("closed", "2026-12-14T12:30:00Z"), ev("reopened", "2026-12-14T12:40:00Z")] });
    ok(reopened.reasons.length === 1 && reopened.reasons[0].includes("closed or reopened since agent-rework's add (2 time(s), the last reopened at 2026-12-14T12:40:00Z by someone)"), `closed and reopened after the add, by anyone: a reason (${reopened.reasons[0]})`);
    ok(acts([], LOGIN, { events: [ev("closed", "2026-12-13T12:00:00Z"), ev("reopened", "2026-12-14T11:59:59Z")] }).reasons.length === 0 && acts([], LOGIN, { events: [ev("closed", "2026-12-13T12:00:00Z"), ev("reopened", "2026-12-14T11:59:59Z")] }).unplaceable === null && acts([], LOGIN, { events: [ev("reopened", "2026-12-14T12:00:01Z")] }).reasons.length === 1, "a close and reopen before the add's second is none; a reopen one second after it is (the boundary)");
    ok(inSecond(acts([], LOGIN, { events: [ev("reopened", "2026-12-14T12:00:00Z")] })) && inSecond(acts([], LOGIN, { events: [ev("closed", "2026-12-14T12:00:00.001Z")] })), "a reopen or a close in the add's own second: unplaceable (review pass 1)");
    ok(acts([], LOGIN, { events: [ev("closed", "not a time")] }).unplaceable?.includes("close or reopen") === true, "a close or reopen at a time that can't be read is unplaceable");
    // Review pass 2: the words for a deleted account, and the last of two approvals named.
    const ghost = acts([], LOGIN, { events: [{ kind: "closed", at: "2026-12-14T12:30:00Z", actor: "" }] });
    ok(ghost.reasons.length === 1 && ghost.reasons[0].endsWith("the last closed at 2026-12-14T12:30:00Z by a deleted account)"), `a close by a deleted account (no actor): said so (${ghost.reasons[0]})`);
    const twice = acts([approval({ at: "2026-12-14T12:30:00Z" }), approval({ at: "2026-12-14T12:45:00Z" })]);
    ok(twice.reasons.length === 1 && twice.reasons[0].endsWith("(at 2026-12-14T12:45:00Z)"), `two approvals since the add: one reason, naming the last (${twice.reasons[0]})`);
    // Review pass 2 (the maintainer's call of 2026-12-30, "Clear act wins"): an act placed for certain and a time in doubt
    // are each read whatever the other holds, so the push can end short on the act.
    const both = (r: ReturnType<typeof acts>, act: string, doubt: string): boolean => r.reasons.length === 1 && r.reasons[0].includes(act) && r.unplaceable?.includes(doubt) === true;
    ok(both(acts([approval({ at: "2026-12-14T12:00:00Z" })], LOGIN, { events: [ev("reopened", "2026-12-14T12:30:00Z")] }), "closed or reopened since", "approval of its PR #100 by the maintainer was made at 2026-12-14T12:00:00Z, in the same second"), "a reopen after the add and an approval in its own second: the act and the doubt both named");
    ok(both(acts([approval({ at: "then" })], LOGIN, { events: [ev("reopened", "2026-12-14T12:30:00Z")] }), "closed or reopened since", "approval of its PR #100 by the maintainer holds a time the read can't place"), "a reopen after the add and an approval at a time that can't be read: both named");
    ok(both(acts([approval()], LOGIN, { events: [ev("closed", "2026-12-14T12:00:00Z")] }), "approved by the maintainer since", "was closed at 2026-12-14T12:00:00Z, in the same second") && both(acts([approval()], LOGIN, { events: [ev("closed", "not a time")] }), "approved by the maintainer since", "close or reopen of its PR #100 holds a time the read can't place"), "an approval after the add and a close in its own second, or at a time that can't be read: both named");
    ok(both(acts([], LOGIN, { events: [ev("closed", "2026-12-14T12:00:00Z"), ev("reopened", "2026-12-14T12:30:00Z")] }), "(1 time(s), the last reopened", "was closed at 2026-12-14T12:00:00Z"), "a close in the add's own second and a reopen after it: the reopen counted, the close in doubt");
    ok(acts([], LOGIN, { events: [ev("closed", "not a time"), ev("reopened", "2026-12-14T12:00:00Z")] }).unplaceable?.includes("holds a time the read can't place") === true, "an unreadable time and one in the add's second: the first doubt named, the unreadable one");
  });

  await section("the feedback a round took, compared with its window read again (rework.ts `takenFeedbackChanged`; SMD-5327 PR 2c-3b)", () => {
    const SINCE = Date.parse("2026-12-14T10:00:00Z");
    const ADD = Date.parse("2026-12-14T12:00:00Z");
    const line = (more: Partial<FeedbackItem> = {}): FeedbackItem => item({ kind: "line", body: "this line", reviewState: "COMMENTED", at: "2026-12-14T11:10:00Z", path: "a.ts", line: 4, ...more });
    const review = (more: Partial<FeedbackItem> = {}): FeedbackItem => item({ kind: "review", body: "the review", reviewState: "COMMENTED", at: "2026-12-14T11:10:00Z", ...more });
    const taken = [item(), review(), line()];
    const diff = (now: FeedbackItem[], took: FeedbackItem[] = taken) => takenFeedbackChanged(pr(now), took, LOGIN, [BOT], SINCE, ADD);
    const same = (d: ReturnType<typeof diff>): boolean => !("unplaceable" in d) && d.changed === 0 && d.untaken === 0;
    const changed = (d: ReturnType<typeof diff>, n = 1): boolean => !("unplaceable" in d) && d.changed === n && d.untaken === 0;
    ok(same(diff(taken)) && same(diff([line(), item(), review()])), "the same items, in any order: nothing changed");
    ok(changed(diff([item({ body: "please fix the bound now", editedAt: "2026-12-14T13:00:00Z" }), review(), line()])), "a body edited since: changed");
    ok(changed(diff([item({ editedAt: "2026-12-14T13:00:00Z" }), review(), line()])), "an edit time moved with the body unchanged: changed (the runner's default, 2026-12-30)");
    ok(changed(diff([item(), review({ reviewState: "DISMISSED" }), line({ reviewState: "DISMISSED" })]), 2) && changed(diff([item(), review({ hidden: true }), line()])) && changed(diff([item(), review()])) && changed(diff([review(), line()])), "a review dismissed (its line comments with it), a review hidden, a line comment resolved (no longer read), a comment deleted: each a piece withdrawn");
    ok(same(diff([item({ html: "<p>rendered anew</p>" }), review(), line()])), "the HTML GitHub renders anew is no change: only the body and the edit time are compared");
    ok(same(diff([item(), review(), line({ line: null })])), "a line comment whose line GitHub nulled (outdated) is no change: the line is no part of an item's identity");
    ok(same(diff([...taken, item({ at: "2026-12-14T12:30:00Z", body: "and one more thing" })])) && same(diff([...taken, item({ at: "2026-12-14T09:00:00Z", body: "before the window" })])), "feedback made after the add, or before the window, is outside it: ignored (2026-12-30, item 2, \"Ignore it\")");
    const d = diff([...taken, item({ body: "unhidden" })]);
    ok(!("unplaceable" in d) && d.changed === 0 && d.untaken === 1, `an item in the window the round didn't take (one restored, unhidden or unresolved): untaken (${JSON.stringify(d)})`);
    ok(changed(diff([item()], [item(), item()])) && same(diff([item(), item()], [item(), item()])), "two identical items taken, one deleted since: one changed, counted as a multiset");
    ok(same(diff([item(), item({ author: "a-stranger", body: "a stranger's" }), item({ author: BOT, body: "the App's" })], [item()])) && same(diff([item(), item({ body: "   " })], [item()])), "a stranger's or the App's item, or one with no body, is none of the window");
    ok(changed(diff([item({ author: LOGIN.toUpperCase() }), review(), line()]), 0), "the author compared case aside");
    const odd = takenFeedbackChanged(pr([item({ editedAt: "then" })]), [item()], LOGIN, [BOT], SINCE, ADD);
    ok("unplaceable" in odd, "an item of the maintainer's at a time that can't be read: unplaceable");
    // Review pass 1: each field the compare reads, changed alone, so dropping it from an item's words or identity fails a row.
    const is = (d: ReturnType<typeof diff>, c: number, u: number): boolean => !("unplaceable" in d) && d.changed === c && d.untaken === u;
    ok(is(diff([item({ body: "please fix the bound, now" }), review(), line()]), 1, 0), "only the body differs, its edit time the same: changed (an item's words)");
    ok(is(diff([item({ at: "2026-12-14T11:05:00Z" }), review(), line()]), 1, 1), "only the time differs, both in the window: one taken item gone, one untaken (an item's identity)");
    ok(is(diff([item(), item({ body: "the review", at: "2026-12-14T11:10:00Z" }), line()]), 1, 1), "only the kind differs, a comment where a review was, its body and time the same: one gone, one untaken (an item's identity)");
    ok(is(diff([item(), review(), line({ path: "b.ts" })]), 1, 1), "only the file differs, a line comment on another file: one gone, one untaken (an item's identity)");
    // Review pass 1: the window opens after `since`, never at it: 2d hands the add's time as the next round's `since`.
    // Review pass 2 (the maintainer's call of 2026-12-30, "Fix it here"): by whole seconds, so an item in a later round's
    // start's own second, which the round before read in its add's second, is in doubt on both sides, and neither window
    // takes it. Here the window starts at a read's time, the PR opened an hour before it.
    const read = (now: FeedbackItem[], took: FeedbackItem[] = taken) => takenFeedbackChanged(pr(now, { createdAt: "2026-12-14T09:00:00Z" }), took, LOGIN, [BOT], SINCE, ADD);
    const atStartSecond = (d: ReturnType<typeof diff>): boolean => "unplaceable" in d && d.unplaceable.startsWith("1 piece(s) made in the same second as the window's start (2026-12-14T10:00:00.000Z)");
    ok(atStartSecond(read([...taken, item({ at: "2026-12-14T10:00:00Z", body: "at the window's start" })])) && atStartSecond(read([...taken, item({ at: "2026-12-14T10:00:00.001Z", body: "a millisecond after" })])), "an item made at a later round's start, or a millisecond after, in its own second: unplaceable (review pass 2)");
    ok(is(read([...taken, item({ at: "2026-12-14T10:00:01Z", body: "a second after" })]), 0, 1) && is(read([...taken, item({ at: "2026-12-14T09:59:59Z", body: "a second before" })]), 0, 0), "an item a second after a later round's start's second: in it, untaken; a second before: outside it, ignored");
    const atStart = feedbackFor(pr([item({ at: "2026-12-14T10:00:00Z" })], { createdAt: "2026-12-14T09:00:00Z" }), RULES, SINCE, ADD);
    const pastStart = feedbackFor(pr([item({ at: "2026-12-14T10:00:01Z" })], { createdAt: "2026-12-14T09:00:00Z" }), RULES, SINCE, ADD);
    ok(atStart.items.length === 0 && atStart.reasons.length === 1 && atStart.reasons[0].includes("same second as the window's start") && atStart.reasons[0].endsWith("hide or delete what was made in the window's start's second, and post it again for a round to take") && pastStart.items.length === 1 && pastStart.reasons.length === 0, `the selection's window alike: an item in a later round's start's second holds the ticket, naming the way out; one a second after is the round's (${JSON.stringify(atStart.reasons)})`);
    // After review pass 2: a window starting at the PR's opening (SINCE, the PR opened at 10:00) holds nothing in its
    // second, since nothing on a PR comes before it opens: an item there is the window's.
    const atOpening = item({ at: "2026-12-14T10:00:00Z", body: "at the PR's opening" });
    ok(same(diff([...taken, atOpening], [...taken, atOpening])) && is(diff([...taken, atOpening]), 0, 1), "an item in the PR's opening second, the window starting at the opening: the round that took it finds nothing changed; one that didn't, an item of its window untaken");
    ok(is(diff([...taken, item({ at: "2026-12-14T09:59:59Z", body: "a second before the opening" })]), 0, 0), "an item a second before the PR's opening second (no PR holds one): outside the window, ignored");
    const openingSecond = feedbackFor(pr([atOpening]), RULES, SINCE, ADD);
    ok(openingSecond.items.length === 1 && openingSecond.reasons.length === 0, `the selection's window alike: an item in the PR's opening second is the round's, no hold (${JSON.stringify(openingSecond.reasons)})`);
  });

  await section("an item or an edit in a bound's own second holds the ticket, and the push's compare alike (rework.ts `windowSecondsDoubt`; SMD-5327 PR 2c-3b review pass 2, the maintainer's call of 2026-12-30, \"Fix it here\")", () => {
    const SINCE = Date.parse("2026-12-14T10:00:00Z");
    const ADD = Date.parse("2026-12-14T12:00:00Z");
    const AT_ADD = "same second as agent-rework's add";
    const fb = (items: FeedbackItem[], since = SINCE, add = ADD, more: Partial<PrFeedback> = {}) => feedbackFor(pr(items, more), RULES, since, add);
    const heldAt = (r: { items: FeedbackItem[]; reasons: string[] }, words: string): boolean => r.items.length === 0 && r.reasons.length === 1 && r.reasons[0].includes(words);
    // Made: GitHub writes 12:00:00 for anything from 12:00:00.000 to .999, before or after an add at 12:00:00.000.
    ok(heldAt(fb([item(), item({ at: "2026-12-14T12:00:00Z", body: "at the add" })]), AT_ADD), "an item made in the add's own second: held (the window's end placed by whole seconds)");
    const before = fb([item(), item({ at: "2026-12-14T11:59:59Z", body: "a second before" })]);
    const after = fb([item(), item({ at: "2026-12-14T12:00:01Z", body: "a second after" })]);
    ok(before.reasons.length === 0 && before.items.length === 2 && after.reasons.length === 0 && after.items.length === 1, "an item a second before the add's second: the window's; a second after: no round's yet, ignored (the boundaries)");
    // An add at 12:00:00.400 and an item GitHub writes as 12:00:00: by milliseconds it reads before the add, and was taken.
    ok(heldAt(fb([item(), item({ at: "2026-12-14T12:00:00Z", body: "written before the add" })], SINCE, Date.parse("2026-12-14T12:00:00.400Z")), AT_ADD), "an add at 12:00:00.400 and an item written as 12:00:00: held, though its written time is before the add");
    // Edited: an edit in the add's own second may come after it, voiding the label, or before it.
    const editedAtAdd = fb([item({ editedAt: "2026-12-14T12:00:00Z" })]);
    ok(heldAt(editedAtAdd, AT_ADD) && editedAtAdd.reasons[0]?.includes("voids") !== true, `an item of the window edited in the add's own second: held, its side of the add unknown, not read as an edit voiding it (${editedAtAdd.reasons[0]})`);
    ok(heldAt(fb([item({ editedAt: "2026-12-14T12:00:00Z" })], SINCE, Date.parse("2026-12-14T12:00:00.400Z")), AT_ADD) && heldAt(fb([item({ editedAt: "2026-12-14T12:00:00.500Z" })]), AT_ADD), "an edit written as 12:00:00 under an add at 12:00:00.400, and one at 12:00:00.500 under an add at 12:00:00.000: each held, by milliseconds the one stood and the other voided");
    const editedBefore = fb([item({ editedAt: "2026-12-14T11:59:59Z" })]);
    const editedAfter = fb([item({ editedAt: "2026-12-14T12:00:01Z" })]);
    ok(editedBefore.reasons.length === 0 && editedBefore.items.length === 1 && editedAfter.reasons.some((r) => r.includes("edited 1 piece(s) of feedback after agent-rework's last add")) && !editedAfter.reasons.some((r) => r.includes(AT_ADD)), "an edit a second before the add's second stands; one a second after voids the label (the boundaries)");
    // What no window takes holds nothing: an item with no body, an edit of an item made before the window's start.
    ok(fb([item(), item({ kind: "review", reviewState: "COMMENTED", body: "", at: "2026-12-14T12:00:00Z" })]).reasons.length === 0 && fb([item(), item({ kind: "review", reviewState: "COMMENTED", body: "", at: "2026-12-14T10:00:00Z" })]).reasons.length === 0, "a review with no body in the add's second, or the window's start's: no window takes it, so it holds nothing");
    ok(fb([item(), item({ at: "2026-12-14T09:00:00Z", editedAt: "2026-12-14T12:00:00Z" })]).reasons.length === 0, "an item made before the window's start, edited in the add's second: no round's, so its edit holds nothing");
    // Both windows: this round's ends at the add, the next round's starts there (2d, 2026-12-30, item 4); each holds it.
    const next = fb([item({ at: "2026-12-14T12:30:00Z", body: "the next round's" }), item({ at: "2026-12-14T12:00:00Z", body: "at the add" })], ADD, Date.parse("2026-12-14T13:00:00Z"));
    ok(heldAt(fb([item(), item({ at: "2026-12-14T12:00:00Z", body: "at the add" })]), AT_ADD) && heldAt(next, "same second as the window's start (2026-12-14T12:00:00.000Z)"), `an item in the add's second: this round's window holds it, and so does the next round's, which starts at the add: never silently either's (${next.reasons[0]})`);
    ok(fb([item(), item({ at: "2026-12-14T12:00:00Z", body: "at the add" }), item({ at: "2026-12-14T10:00:00Z", body: "at the start" })], SINCE, ADD, { createdAt: "2026-12-14T09:00:00Z" }).reasons[0]?.startsWith("1 piece(s) of the maintainer's feedback made or edited in the same second as agent-rework's add (2026-12-14T12:00:00.000Z), and 1 piece(s) made in the same second as the window's start (2026-12-14T10:00:00.000Z)"), "one in each second (the window starting at a read's time, after the PR opened): both counted, in one reason");
    // After review pass 2: the add in the PR's opening second, the window starting at the opening: an item in that second
    // is after the start, but its side of the add still can't be told.
    const addAtOpening = fb([item({ at: "2026-12-14T10:00:00Z", body: "at the opening and the add" })], SINCE, Date.parse("2026-12-14T10:00:00.500Z"));
    ok(heldAt(addAtOpening, AT_ADD) && !addAtOpening.reasons[0].includes("window's start"), `an item in the PR's opening second, the add in that second too: held by the add's bound alone (${addAtOpening.reasons[0]})`);
    // The selection holds on it, and the dry run says why.
    const v = selectRework([ticket("SMD-1")], facts({ feedback: pr([item(), item({ at: "2026-12-14T12:00:00Z", body: "at the add" })]) }), RULES)[0];
    ok(!v.take && v.reasons.length === 1 && v.reasons[0].includes(AT_ADD) && v.feedback === null, `the selection holds it, saying why (${v.reasons[0]})`);
    // The push's compare by the same rule (`takenFeedbackChanged`): unplaceable, so the push ends marked step8End.
    const diff = (now: FeedbackItem[], took: FeedbackItem[] = [item()]) => takenFeedbackChanged(pr(now), took, LOGIN, [BOT], SINCE, ADD);
    const unplaced = (d: ReturnType<typeof diff>): boolean => "unplaceable" in d && d.unplaceable.includes(AT_ADD);
    ok(unplaced(diff([item(), item({ at: "2026-12-14T12:00:00Z", body: "at the add" })])) && unplaced(diff([item({ editedAt: "2026-12-14T12:00:00Z" })])), "at the push: an item made, or a taken item edited, in the add's own second: unplaceable");
    const nextSecond = diff([item(), item({ at: "2026-12-14T12:00:01Z", body: "a second after" })]);
    ok(!("unplaceable" in nextSecond) && nextSecond.changed === 0 && nextSecond.untaken === 0, "at the push: an item a second after the add's second: outside the window, ignored");
  });

  await section("the selection holds a PR approved by the maintainer, or closed and reopened, since the add (SMD-5327 PR 2c-3b; the maintainer's call, 2026-12-30, \"Hold at selection too\")", () => {
    const approved = reworkReasons(ticket("SMD-1"), facts({ feedback: pr([item(), item({ kind: "review", body: "", reviewState: "APPROVED", at: "2026-12-14T13:00:00Z" })]) }), RULES);
    ok(approved.reasons.length === 1 && approved.reasons[0].startsWith("its PR #100 was approved by the maintainer since agent-rework's add (at 2026-12-14T13:00:00Z): a round would end short at its push"), `approved since the add: held, saying why (${approved.reasons[0]})`);
    const reopened = reworkReasons(ticket("SMD-1"), facts({ feedback: pr([item()], { events: [{ kind: "closed", at: "2026-12-14T12:30:00Z", actor: LOGIN }, { kind: "reopened", at: "2026-12-14T12:31:00Z", actor: LOGIN }] }) }), RULES);
    ok(reopened.reasons.length === 1 && reopened.reasons[0].includes("closed or reopened since agent-rework's add"), `closed and reopened since the add: held (${reopened.reasons[0]})`);
    const before = reworkReasons(ticket("SMD-1"), facts({ feedback: pr([item(), item({ kind: "review", body: "", reviewState: "APPROVED", at: "2026-12-14T11:30:00Z" })], { events: [{ kind: "closed", at: "2026-12-14T10:30:00Z", actor: LOGIN }, { kind: "reopened", at: "2026-12-14T10:31:00Z", actor: LOGIN }] }) }), RULES);
    ok(before.reasons.length === 0 && before.since === "2026-12-14T10:00:00Z", `an approval, and a close and reopen, before the add: taken, its window's start the PR's opening (${before.reasons.join("; ")}, ${before.since})`);
    // Review pass 1: an act in the add's own second holds the ticket too, by the same rule as the push (`actsSinceAdd`).
    const review = (at: string): FeedbackItem => item({ kind: "review", body: "", reviewState: "APPROVED", at });
    const heldInSecond = (r: ReturnType<typeof reworkReasons>): boolean => r.reasons.length === 1 && r.reasons[0].includes("in the same second as agent-rework's add");
    ok(heldInSecond(reworkReasons(ticket("SMD-1"), facts({ feedback: pr([item(), review("2026-12-14T12:00:00Z")]) }), RULES)) && heldInSecond(reworkReasons(ticket("SMD-1"), facts({ feedback: pr([item()], { events: [{ kind: "reopened", at: "2026-12-14T12:00:00Z", actor: LOGIN }] }) }), RULES)), "an approval, or a reopen, in the add's own second: held, its order against the add unknown");
    const midTicket = ticket("SMD-1", { history: [add("2026-12-10T09:00:00Z", ["L-ready"]), add("2026-12-14T12:00:00.400Z", ["L-rework"])] });
    ok(heldInSecond(reworkReasons(midTicket, facts({ feedback: pr([item(), review("2026-12-14T12:00:00Z")]) }), RULES)), "an add at 12:00:00.400 and an approval GitHub writes as 12:00:00: held");
    const nextSecond = reworkReasons(ticket("SMD-1"), facts({ feedback: pr([item(), review("2026-12-14T12:00:01Z")]) }), RULES);
    ok(nextSecond.reasons.length === 1 && nextSecond.reasons[0].includes("approved by the maintainer since agent-rework's add"), `an approval one second after the add's second: held as an act (${nextSecond.reasons[0]})`);
    ok(reworkReasons(ticket("SMD-1"), facts({ feedback: pr([item(), review("2026-12-14T11:59:59Z")]) }), RULES).reasons.length === 0, "an approval one second before the add's second: taken");
    const odd = reworkReasons(ticket("SMD-1"), facts({ feedback: pr([item()], { events: [{ kind: "closed", at: "then", actor: LOGIN }] }) }), RULES);
    ok(odd.reasons.length === 1 && odd.reasons[0].includes("can't place"), "a close or reopen at a time that can't be read holds it");
    ok(reworkReasons(ticket("SMD-1"), facts({ runs: [run({ lastReadAt: "2026-12-14T10:30:00Z" })] }), RULES).since === "2026-12-14T10:30:00Z" && reworkReasons(ticket("SMD-1"), facts({ runs: [] }), RULES).since === null, "`since` is the last landed round's read time where there is one; null where the rule stopped before it");
    // After review pass 2: the selection's window starts at the PR's opening on a first round, and holds nothing in its
    // second; a later read's start keeps its second's doubt, though the read falls in the opening's own second.
    const opening = (at: string, lastReadAt: string | null = null) => reworkReasons(ticket("SMD-1"), facts({ runs: [run({ lastReadAt })], feedback: pr([item({ at, body: "at the PR's opening" })]) }), RULES);
    const firstRound = opening("2026-12-14T10:00:00Z");
    ok(firstRound.reasons.length === 0 && firstRound.items.length === 1 && firstRound.since === "2026-12-14T10:00:00Z", `a maintainer comment in the PR's opening second, the window starting at the opening: taken, no hold (${firstRound.reasons.join("; ")})`);
    const laterRead = opening("2026-12-14T10:30:00Z", "2026-12-14T10:30:00Z");
    const readInOpening = opening("2026-12-14T10:00:00Z", "2026-12-14T10:00:00.500Z");
    ok(laterRead.reasons.length === 1 && laterRead.reasons[0].includes("same second as the window's start (2026-12-14T10:30:00.000Z)") && readInOpening.reasons.length === 1 && readInOpening.reasons[0].includes("same second as the window's start (2026-12-14T10:00:00.500Z)"), `the same item in the second of a later read the window starts at, that read in the PR's opening second or after it: held (${laterRead.reasons.join("; ")}; ${readInOpening.reasons.join("; ")})`);
    const beforeOpening = opening("2026-12-14T09:59:59Z");
    ok(beforeOpening.reasons.length === 1 && beforeOpening.reasons[0].startsWith("no feedback from the maintainer"), `an item a second before the PR's opening second: outside the window (${beforeOpening.reasons.join("; ")})`);
    // Review pass 2: null where the window's start, reached, can't be read.
    const noStart = reworkReasons(ticket("SMD-1"), facts({ feedback: pr([item()], { createdAt: "not a time" }) }), RULES);
    ok(noStart.since === null && noStart.reasons.some((r) => r.includes("where the last landed round's window ended, or when the PR opened, can't be read")), `the PR's opening that can't be read, no round landed: held, \`since\` null (${noStart.since}, ${noStart.reasons.join("; ")})`);
    // Review pass 2 (the maintainer's call of 2026-12-30, "Clear act wins"): the selection holds on an act and a doubt alike, naming both.
    const actAndDoubt = reworkReasons(ticket("SMD-1"), facts({ feedback: pr([item(), review("2026-12-14T12:00:00Z")], { events: [{ kind: "reopened", at: "2026-12-14T12:30:00Z", actor: LOGIN }] }) }), RULES);
    ok(actAndDoubt.reasons.length === 2 && actAndDoubt.reasons[0].includes("closed or reopened since agent-rework's add") && actAndDoubt.reasons[1].includes("in the same second as agent-rework's add"), `a reopen after the add and an approval in its own second: held, both named (${actAndDoubt.reasons.join("; ")})`);
  });

  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  if (!process.argv.slice(2).includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/rework-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
