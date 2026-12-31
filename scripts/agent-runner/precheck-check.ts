/**
 * precheck-check.ts — the offline self-check of the reads before a publish (precheck.ts, SMD-4087 cut 3b-2a): each
 * reason `ticketReasons` and `workReasonsFor` find, the run's own work (its claim, branch and PR) left out of "nobody's
 * work", and `prePublishCheck` end to end on a stubbed Linear client, git and fetch — a clean ticket publishes, a
 * changed one is handed to a person, and claims that can't be read throw, so the publish is left owed. No key, no
 * network. CI runs it:
 *
 *   bun scripts/agent-runner/precheck-check.ts --self-check
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Gql } from "../../db/linear-api.ts";
import { sha256Text, type Config, type Fetch, type Runner } from "./facts.ts";
import { DEFAULT_LIMITS, HOURS } from "./gates.ts";
import { REASON_CAP, REASONS_SAID, REWORK_ADDED_AGAIN, entityNotFound, prePublishCheck, preRoundPushCheck, roundLabelsOf, roundTicketReasons, roundWorkReasons, sayReasons, ticketReasons, withoutOwnWork, withoutRoundWork, workReasonsFor, type Briefed, type LeftIn, type OwnWork, type RoundLabelIds, type RoundLabels, type RoundPrecheckDeps, type RoundWork } from "./precheck.ts";
import { RUN_RECORDS_LIMIT, type BranchPrs, type Claim, type ClaimsRead, type Facts, type Rules, type Ticket } from "./select.ts";

const MAINTAINER = "11111111-2222-3333-4444-555555555555";
const RULES: Rules = { handedBackLabelId: "L-back" };
const OWN = "claim-own";
const BRANCH = "agent/smd-9-fix-the-thing";
const HEAD = "c".repeat(40);
const BOT = "ob1-agent-runner[bot]";
const SINCE = "2026-11-29T00:00:00.000Z";
/** The run's directory: under a state no records are in, so no other run of the ticket is read (SMD-5000 PR 2a). */
const RUN_DIR = "/nonexistent/agent-runner/runs/2026-11-29T00-00-00-000Z";
const OWN_WORK: OwnWork = { claimId: OWN, branch: BRANCH, head: HEAD, bot: BOT, since: SINCE, dir: RUN_DIR };
/** A merged or closed PR from the run's branch, opened at `at` (the first argument names who opened it, for the reader: the rule reads only the time). */
const ended = (_by: string, at: string) => ({ createdAt: at });
const BRIEFED: Briefed = { identifier: "SMD-9", title: "Fix the thing", description: "## Problem\nbroken\n## Verify\n- it works" };
/** When the operator approved the ticket's text, before the run began (SINCE). */
const APPROVED_AT = "2026-11-01T00:00:00.000Z";

/** The ticket as the board reads it once the runner moved it: In Progress, its text the brief's, its hashes of that text. */
const row = (over: Partial<Ticket> = {}): Ticket => ({
  identifier: "SMD-9", title: BRIEFED.title, titleSha256: sha256Text(BRIEFED.title), descriptionSha256: sha256Text(BRIEFED.description), priority: 3, createdAt: "2026-10-01T00:00:00.000Z", stateType: "started", stateName: "In Progress",
  assigneeId: null, delegateId: null, labelIds: [], history: [], historyComplete: false, blockers: [], blockersComplete: true, ...over,
});
/** The brain's open approval of the brief's text, by an operator, as `GET /v1/approvals` answers it. */
const approvalRow = (over: Record<string, unknown> = {}) => ({
  id: "ap-9", seq: 9, ticket: "SMD-9", titleSha256: sha256Text(BRIEFED.title), descriptionSha256: sha256Text(BRIEFED.description), textCopiedAt: APPROVED_AT, linearUpdatedAt: APPROVED_AT,
  policy: null, reasons: null, decider: { name: "maintainer-operator", agentId: "op-agent", kind: "operator", declared: false }, approvedAt: APPROVED_AT,
  closedAt: null, closeReason: null, closedBy: null, withdrawnBy: null, live: true, notLive: null, matchesCopy: true, ...over,
});
const claim = (over: Partial<Claim> = {}): Claim => ({ id: OWN, issue: "SMD-9", piece: null, holder: "agent-runner", label: "agent-runner@mac agent/smd-9-fix-the-thing", state: "live", expiresAt: "2026-12-01T00:00:00.000Z", ...over });
const facts = (over: Partial<Facts> = {}, claims: ClaimsRead = { claims: [claim()], truncated: false }, prs: Record<string, BranchPrs> = {}): Facts => ({
  branches: [], worktrees: [], openPrs: [], trustedAuthors: ["mharris-sgymd"], claims: () => claims, prsOfBranch: (b) => prs[b] ?? null, ...over,
});
/** The ticket's reasons then its work's, from the two pure functions prePublishCheck calls (it reads the work only when the ticket gives none). */
const prePublishReasons = (input: { briefed: Briefed; leftIn: LeftIn; own: OwnWork; row: Ticket; fresh: { title: string; description: string } | null; rules: Rules; facts: Facts; approved: string[] }): string[] =>
  [...ticketReasons(input), ...workReasonsFor(input.briefed.identifier, input.facts, input.own)];
const reasons = (over: { leftIn?: LeftIn; row?: Ticket; fresh?: { title: string; description: string } | null; facts?: Facts; approved?: string[] } = {}): string[] =>
  prePublishReasons({ briefed: BRIEFED, leftIn: over.leftIn ?? "In Progress", own: OWN_WORK, row: over.row ?? row(), fresh: over.fresh === undefined ? { title: BRIEFED.title, description: BRIEFED.description } : over.fresh, rules: RULES, facts: over.facts ?? facts(), approved: over.approved ?? [] });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export async function selfCheck(): Promise<number> {
  let passed = 0;
  let failed = 0;
  const ok = async (check: () => unknown, what: string): Promise<void> => {
    let pass = false;
    let note = "";
    try {
      pass = Boolean(await check());
    } catch (e) {
      note = ` (it threw: ${String((e as Error)?.message ?? e).slice(0, 200)})`;
    }
    if (pass) passed++;
    else failed++;
    console.log(`  ${pass ? "✓" : "✗"} ${what}${note}`);
  };
  const says = (r: string[], text: string): boolean => r.length > 0 && r.some((x) => x.includes(text));

  console.log("the reasons not to publish (ticketReasons, workReasonsFor)");
  await ok(() => reasons().length === 0, "a ticket as the runner left it, with nobody's work but the run's own claim: no reason");
  await ok(() => says(reasons({ row: row({ stateType: "backlog", stateName: "Backlog" }) }), "not In Progress") && says(reasons({ row: row({ stateType: "started", stateName: "In Review" }) }), "In Review"), "a ticket moved out of In Progress is a reason");
  await ok(() => reasons({ leftIn: "unknown", row: row({ stateType: "backlog", stateName: "Backlog" }) }).length === 0 && reasons({ leftIn: "unknown" }).length === 0 && says(reasons({ leftIn: "unknown", row: row({ stateType: "started", stateName: "In Review" }) }), "not In Progress or Backlog"), "where the move to In Progress failed (its reply perhaps lost), Backlog and In Progress both pass, and any other state is a reason");
  await ok(() => says(reasons({ row: row({ stateType: "unstarted", stateName: "In Progress" }) }), "not In Progress"), "a state named In Progress of another type is a reason");
  await ok(() => reasons({ row: row({ labelIds: [] }) }).length === 0 && says(reasons({ row: row({ labelIds: ["L-back"] }) }), "handed back"), "the ready label off is no reason (it approves nothing since SMD-5000 PR 2a); the hand-back label put on is one");
  await ok(() => says(reasons({ approved: ["no approval in the brain (approve_ticket): a label approves nothing"] }), "no approval in the brain"), "the approval check's reasons are the ticket's own, as the selection makes them");
  await ok(() => says(reasons({ row: row({ assigneeId: "u1" }) }), "assigned") && says(reasons({ row: row({ delegateId: "a1" }) }), "delegated"), "a ticket assigned to someone, or delegated to an agent, is a reason");
  await ok(() => says(reasons({ row: row({ blockers: [{ identifier: "SMD-8", stateType: "started" }] }) }), "blocked by SMD-8") && reasons({ row: row({ blockers: [{ identifier: "SMD-8", stateType: "completed" }] }) }).length === 0 && says(reasons({ row: row({ blockersComplete: false }) }), "more relations"), "an open blocker is a reason, a settled one isn't, and relations not read whole are");
  await ok(() => says(reasons({ fresh: { title: "Fix another thing", description: BRIEFED.description } }), "title is not") && says(reasons({ fresh: { title: BRIEFED.title, description: `${BRIEFED.description}\n- and more` } }), "description is not") && says(reasons({ fresh: null }), "couldn't be read again"), "a title or description that isn't the brief's text, or that can't be read, is a reason");
  await ok(() => says(reasons({ facts: facts({}, { claims: [claim(), claim({ id: "claim-other", holder: "codex", label: "codex@laptop michaelharris/smd-9-x" })], truncated: false }) }), "not nobody's work: a live claim by codex"), "another live claim on the ticket is a reason");
  await ok(() => reasons({ facts: facts({}, { claims: [claim({ state: "lapsed" })], truncated: false }) }).length === 0, "the run's own claim is never counted, whatever its state (the renewal before publishing reads that)");
  await ok(() => says(reasons({ facts: facts({ branches: [{ name: "michaelharris/smd-9-wip", sha: "abc" }] }) }), "branch michaelharris/smd-9-wip (no PR)"), "a branch naming the ticket, with no merged PR, is a reason");
  await ok(() => says(reasons({ facts: facts({ openPrs: [{ number: 5, title: "[core] SMD-9 by hand", body: "", head: "x", author: "someone" }] }) }), "open PR 5"), "an open PR naming the ticket is a reason");
  await ok(() => says(reasons({ facts: facts({}, { claims: [claim(), claim({ id: "claim-piece", piece: "PR 2", holder: "codex" })], truncated: false }) }), 'piece "PR 2"'), "another claim on a piece of the ticket is a reason");

  console.log("the run's own work: its branch and PR on a retry");
  const pushed = (sha: string): Facts => facts({ branches: [{ name: BRANCH, sha }] }, { claims: [claim()], truncated: false }, { [BRANCH]: { open: false, merged: false, closedHeads: [] } });
  await ok(() => reasons({ facts: pushed(HEAD) }).length === 0, "the run's own branch, pushed at the gated commit by an earlier try, is not someone's work");
  await ok(() => says(reasons({ facts: pushed("d".repeat(40)) }), `branch ${BRANCH}`), "its branch at any other commit is: someone or something moved it");
  const withPr = (author: string, head = BRANCH): Facts => facts({ branches: [{ name: BRANCH, sha: HEAD }], openPrs: [{ number: 7, title: "[core] Fix the thing (SMD-9)", body: "", head, author }] }, { claims: [claim()], truncated: false }, { [BRANCH]: { open: true, merged: false, closedHeads: [] } });
  await ok(() => reasons({ facts: withPr("OB1-Agent-Runner[bot]") }).length === 0, "the App's own draft PR from the branch (its reply lost) is not someone's work, whatever the login's case");
  await ok(() => says(reasons({ facts: withPr("someone") }), "open PR 7 by someone") && says(reasons({ facts: withPr(BOT, "agent/smd-9-other") }), "open PR 7"), "a PR from the branch by anyone else, or the App's from another branch, is");
  await ok(() => {
    const own = (prs: { open: boolean; merged: boolean }, extra: Partial<Facts> = {}) => facts({ branches: [{ name: BRANCH, sha: HEAD }], ...extra }, { claims: [claim()], truncated: false }, { [BRANCH]: { ...prs, closedHeads: [], ended: [ended(BOT, "2026-11-29T01:00:00Z")] } });
    const alongside = own({ open: true, merged: false }, { openPrs: [{ number: 8, title: "t", body: "", head: BRANCH, author: BOT }] });
    return says(reasons({ facts: own({ open: false, merged: true }) }), `a PR from the run's branch ${BRANCH}, opened since the run began, was merged or closed`) && says(reasons({ facts: own({ open: false, merged: false }) }), "was merged or closed") && says(reasons({ facts: alongside }), "was merged or closed");
  }, "the App's PR for this run, merged or closed, is a reason, an open one beside it or not: a retry opens no second one");
  await ok(() => {
    const lapsed = Array.from({ length: 8 }, (_, i) => claim({ id: `l${i}`, holder: "codex", state: "lapsed", label: `codex@laptop michaelharris/smd-9-${i}` }));
    const f = facts({}, { claims: [claim(), ...lapsed], truncated: false }, { [BRANCH]: { open: false, merged: false, closedHeads: [], ended: [ended(BOT, "2026-11-29T01:00:00Z")] } });
    const r = reasons({ facts: f });
    return r[0].includes("opened since the run began, was merged or closed") && sayReasons(r).startsWith("a PR from the run's branch");
  }, "the run's own PR, merged or closed, is the first reason, so the reasons' cap never hides it");
  await ok(() => {
    // A person pushed onto the draft and closed it: its head is no longer the gated commit, but it is still this run's PR.
    const moved = facts({}, { claims: [claim()], truncated: false }, { [BRANCH]: { open: false, merged: false, closedHeads: ["d".repeat(40)], ended: [ended(BOT.toUpperCase(), "2026-11-29T02:00:00Z")] } });
    return says(reasons({ facts: moved }), "was merged or closed");
  }, "a PR for this run is told by its opening time, not its head: one a person pushed onto, then closed, still stops a retry");
  await ok(() => {
    // Branch names are the ticket's and title's: an earlier run's PR from the same name, opened before this run, is not this run's.
    const earlier = facts({}, { claims: [claim()], truncated: false }, { [BRANCH]: { open: false, merged: true, closedHeads: ["e".repeat(40)], ended: [ended(BOT, "2026-11-01T00:00:00Z")] } });
    const someone = facts({}, { claims: [claim()], truncated: false }, { [BRANCH]: { open: false, merged: false, closedHeads: [HEAD], ended: [ended("someone", "2026-11-29T03:00:00Z")] } });
    return reasons({ facts: earlier }).length === 0 && says(reasons({ facts: someone }), "was merged or closed");
  }, "an earlier run's PR from the same branch name, opened before the run, is no reason; one a person opened from it since, then closed, is");
  await ok(() => {
    const odd = (at: string, since = SINCE) => prePublishReasons({ briefed: BRIEFED, leftIn: "In Progress", own: { ...OWN_WORK, since }, row: row(), fresh: { title: BRIEFED.title, description: BRIEFED.description }, rules: RULES, facts: facts({}, { claims: [claim()], truncated: false }, { [BRANCH]: { open: false, merged: false, closedHeads: [], ended: [ended(BOT, at)] } }), approved: [] });
    return says(odd("not a time"), "was merged or closed") && says(odd("2026-11-01T00:00:00Z", "not a time"), "was merged or closed");
  }, "an opening time or a run start that can't be read counts the App's PR as this run's: it errs to a person");
  await ok(() => {
    const tree = (sha: string): Facts => facts({ worktrees: [{ path: "/home/x/src/repo-draft", branch: BRANCH, sha }] }, { claims: [claim()], truncated: false }, { [BRANCH]: { open: true, merged: false, closedHeads: [] } });
    return reasons({ facts: tree(HEAD) }).length === 0 && says(reasons({ facts: tree("d".repeat(40)) }), "worktree /home/x/src/repo-draft");
  }, "a worktree on the run's branch at the gated commit (the maintainer reading the draft) is its own; at another commit, it is someone's work");
  await ok(() => { const f = withoutOwnWork(pushed(HEAD), { ...OWN_WORK, bot: null }); return f.branches.length === 0 && withoutOwnWork(withPr(BOT), { ...OWN_WORK, bot: null }).openPrs.length === 1; }, "with no App configured, no PR is taken for the run's own");

  console.log("the run's own claim left out");
  await ok(() => {
    const f = withoutOwnWork(facts({}, { claims: [claim(), claim({ id: "x" })], truncated: true }), OWN_WORK);
    const r = f.claims("SMD-9");
    return !("unreadable" in r) && r.claims.map((c) => c.id).join() === "x" && r.truncated;
  }, "only the claim with the run's id is dropped; the others and the truncation stay");
  await ok(() => { const r = withoutOwnWork(facts({}, { unreadable: "down" }), OWN_WORK).claims("SMD-9"); return "unreadable" in r && r.unreadable === "down"; }, "claims that couldn't be read stay unreadable");

  console.log("the reads before a publish, end to end (prePublishCheck)");
  const cfg: Config = { team: "SMD", initiative: "Initiative", maintainerLinearId: MAINTAINER, repo: "MHarris-SgyMd/OB1", githubAppId: "1", githubAppInstallationId: "2", githubAppSlug: "ob1-agent-runner", githubAppBotUserId: "3", mainCheckout: "/home/x/src/repo", restUrl: "http://127.0.0.1:8010/api", maintainerGithubLogin: null, limits: { ...DEFAULT_LIMITS }, hours: HOURS };
  const node = (over: Record<string, unknown> = {}) => ({
    identifier: "SMD-9", title: BRIEFED.title, description: BRIEFED.description, priority: 3, createdAt: "2026-10-01T00:00:00.000Z", state: { name: "In Progress", type: "started" }, assignee: null, delegate: null, labelIds: [],
    inverseRelations: { pageInfo: { hasNextPage: false }, nodes: [] },
    ...over,
  });
  const world = (over: { nodes?: unknown[]; text?: { identifier: string; title: string; description: string | null; state?: { name: string; type: string } } | null; textFails?: boolean | "transport"; tier?: string; claims?: Response; branches?: string; openPrs?: unknown[]; branchPrs?: unknown[]; approvals?: Response; own?: OwnWork } = {}) => {
    const queries: string[] = [];
    const sent: { url: string; init?: RequestInit }[] = [];
    const gql = (async (query: string) => {
      queries.push(query);
      const data = query.includes("initiatives(")
        ? { initiatives: { nodes: [{ id: "i", name: "Initiative" }] } }
        : query.includes("issueLabels")
          ? { issueLabels: { nodes: [{ id: "L-ready", name: "agent-ready" }, { id: "L-back", name: "agent-handed-back" }] } }
          : query.includes("issue(id:")
            ? { issue: over.text === undefined ? { identifier: "SMD-9", title: BRIEFED.title, description: BRIEFED.description } : over.text }
            : { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: over.nodes ?? [node()] } };
      if (over.textFails && query.includes("issue(id:")) return { data: { issue: null }, errors: [{ message: over.textFails === "transport" ? "fetch failed: timeout" : "Entity not found: Issue" }] };
      return { data, errors: [] };
    }) as unknown as Gql;
    const runs: string[] = [];
    const run: Runner = async (cmd) => (runs.push(cmd.join(" ")), { code: 0, stderr: "", stdout: cmd.includes("ls-remote") ? (over.branches ?? "a1a1\trefs/heads/main\n") : cmd.includes("worktree") ? "worktree /home/x/src/repo\nHEAD a1a1\nbranch refs/heads/main\n" : "a1a1 main\n" });
    const fetch: Fetch = async (u, init) => {
      sent.push({ url: u, init });
      if (u === "http://127.0.0.1:8010/api/v1/brain") return json({ tier: over.tier ?? "stable" });
      if (u === "http://127.0.0.1:8010/api/v1/whoami") return json({ agentId: "runner-agent" });
      if (u === "http://127.0.0.1:8010/api/v1/approvals") return over.approvals ?? json({ ticket: null, approvals: [approvalRow()], truncated: false, nextBeforeSeq: null });
      if (u.startsWith("http://127.0.0.1:8010/api/v1/claims?ticket=SMD-9&")) return over.claims ?? json({ claims: [claim()], truncated: false });
      if (u.startsWith("https://api.github.com/repos/MHarris-SgyMd/OB1/pulls?state=open")) return json(over.openPrs ?? []);
      if (u.startsWith(`https://api.github.com/repos/MHarris-SgyMd/OB1/pulls?state=all&per_page=100&head=${encodeURIComponent(`MHarris-SgyMd:${BRANCH}`)}&`)) return json(over.branchPrs ?? []);
      if (u.startsWith("https://api.github.com/repos/MHarris-SgyMd/OB1/pulls?state=all")) return json([]);
      return json({ message: "the stub doesn't know this URL" }, 404);
    };
    const deps = { gql, run, fetch, brainKey: "bk", githubToken: null, cfg };
    const check = () => prePublishCheck({ briefed: BRIEFED, leftIn: "In Progress", own: over.own ?? OWN_WORK }, deps);
    return { check, deps, queries, sent, runs };
  };
  await ok(async () => { const w = world(); const r = await w.check(); return r.ok && w.queries.every((q) => !/^\s*mutation\b/.test(q)) && w.sent.every((s) => (s.init?.method ?? "GET") === "GET"); }, "a ticket as the runner left it publishes, and the check writes nothing: queries and GETs alone");
  await ok(async () => { const r = await world({ nodes: [] }).check(); return !r.ok && r.reason.includes("no longer on the board") && !("closed" in r); }, "a ticket gone from the board is handed to a person");
  await ok(async () => { const r = await world({ nodes: [], text: { identifier: "SMD-9", title: BRIEFED.title, description: BRIEFED.description, state: { name: "Canceled", type: "canceled" } } }).check(); return !r.ok && r.reason.includes("was closed (Canceled)") && "closed" in r && r.closed === true; }, "a ticket closed meanwhile is said closed, so the caller releases it and leaves it as the person left it");
  await ok(async () => { const r = await world({ nodes: [], text: { identifier: "SMD-9", title: BRIEFED.title, description: BRIEFED.description, state: { name: "Backlog", type: "backlog" } } }).check(); return !r.ok && r.reason.includes("no longer on the board") && !("closed" in r); }, "a ticket off the board but open (unlabelled) is not said closed");
  await ok(async () => { const r = await world({ nodes: [], text: { identifier: "SMD-10", title: "t", description: null, state: { name: "Done", type: "completed" } } }).check(); return !r.ok && !("closed" in r) && r.reason.includes("no longer on the board"); }, "another issue answered closed is not taken for this one's state");
  await ok(async () => { const r = await world({ nodes: [], textFails: true }).check(); return !r.ok && r.reason.includes("was deleted") && "closed" in r && r.closed === true; }, "a ticket off the board that Linear says isn't found was deleted: said closed, so its claim is released and nothing on Linear touched");
  await ok(async () => {
    const trashed = await world({ nodes: [], text: { identifier: "SMD-9", title: BRIEFED.title, description: BRIEFED.description, state: { name: "Backlog", type: "backlog" }, trashed: true } as never }).check();
    const archived = await world({ text: { identifier: "SMD-9", title: BRIEFED.title, description: BRIEFED.description, state: { name: "In Progress", type: "started" }, archivedAt: "2026-11-29T00:00:00Z" } as never }).check();
    return !trashed.ok && "closed" in trashed && trashed.reason.includes("was deleted") && !archived.ok && "closed" in archived && archived.reason.includes("was archived");
  }, "a ticket in Linear's trash (deleted, answered with its old state for 30 days) or archived is said closed");
  await ok(() => entityNotFound("Linear GraphQL error: Entity not found: Issue") && entityNotFound('Linear returned HTTP 400 Bad Request: {"errors":[{"message":"Entity not found: Issue"}]}') && !entityNotFound("Linear returned HTTP 503 Service Unavailable: Entity not found") && !entityNotFound('Linear returned HTTP 500 Internal Server Error: {"errors":[{"message":"Entity not found: Issue"}]}') && !entityNotFound("fetch failed: Entity not found") && !entityNotFound('Linear returned HTTP 400 Bad Request: {"errors":[{"message":"Argument Validation Error"}]}'), "Linear's not-found is read in both forms it comes in, and nothing else is taken for it");
  await ok(async () => { try { await world({ textFails: true }).check(); return false; } catch { return true; } }, "a text read that fails for a ticket still on the board throws: the publish is left owed");
  await ok(async () => { try { await world({ nodes: [], textFails: "transport" }).check(); return false; } catch { return true; } }, "off the board, a text read that fails for any reason but \"not found\" throws too: a closed ticket is off the board, and only its state tells it from an unlabelled one");
  await ok(async () => { const r = await world({ nodes: [node({ assignee: { id: "u1" } })] }).check(); return !r.ok && r.reason.includes("assigned"); }, "a ticket assigned meanwhile is handed to a person");
  await ok(async () => { const r = await world({ text: { identifier: "SMD-9", title: BRIEFED.title, description: "rewritten" } }).check(); return !r.ok && r.reason.includes("description is not"); }, "a description rewritten meanwhile is handed to a person, though the history shows no edit");
  await ok(async () => {
    const empty = { ...BRIEFED, description: "" };
    const w = world({ text: { identifier: "SMD-9", title: BRIEFED.title, description: null } });
    const r = await prePublishCheck({ briefed: empty, leftIn: "In Progress", own: OWN_WORK }, w.deps);
    const r2 = await prePublishCheck({ briefed: BRIEFED, leftIn: "In Progress", own: OWN_WORK }, w.deps);
    return r.ok && !r2.ok && r2.reason.includes("description is not");
  }, "a ticket with no description (Linear's null) matches a brief that carried none, and not one that carried text");
  await ok(async () => { const r = await world({ text: null }).check(); return !r.ok && r.reason.includes("couldn't be read again"); }, "a ticket whose text can't be read again is handed to a person");
  /** Whether a check's answer says someone acted. */
  const actedOf = (r: Awaited<ReturnType<typeof prePublishCheck>>) => !r.ok && "acted" in r && r.acted === true;
  await ok(async () => {
    const unread = await world({ text: null }).check();
    const assigned = await world({ nodes: [node({ assignee: { id: "u1" } })] }).check();
    const rewritten = await world({ text: { identifier: "SMD-9", title: BRIEFED.title, description: "rewritten" } }).check();
    const gone = await world({ nodes: [] }).check();
    const branch = await world({ branches: "a1a1\trefs/heads/main\nb2b2\trefs/heads/michaelharris/smd-9-by-hand\n" }).check();
    return !actedOf(unread) && actedOf(assigned) && actedOf(rewritten) && actedOf(gone) && actedOf(branch);
  }, "a reason that is someone's act (assigned, rewritten, off the board, another branch) says acted; a read the check couldn't complete doesn't (cut 3b-2b)");
  await ok(async () => {
    const relations = await world({ nodes: [node({ inverseRelations: { pageInfo: { hasNextPage: true }, nodes: [] } })] }).check();
    const unreadHeld = await world({ text: null, branches: "a1a1\trefs/heads/main\nb2b2\trefs/heads/michaelharris/smd-9-by-hand\n" }).check();
    return actedOf(relations) && actedOf(unreadHeld) && "reason" in unreadHeld && unreadHeld.reason.includes("smd-9-by-hand");
  }, "more relations than read is an act, and a text not read again still reads the work, where another branch is an act (cut 3b-2b)");
  await ok(async () => {
    const cutList = await world({ claims: json({ claims: [claim()], truncated: true }) }).check();
    return !cutList.ok && "reason" in cutList && cutList.reason.includes("claim list was cut") && !actedOf(cutList);
  }, "a claim list cut at its limit is a read limit, no act (cut 3b-2b)");

  console.log("the approval at publish (SMD-5000 PR 2a)");
  await ok(async () => { const w = world(); const r = await w.check(); const urls = w.sent.map((x) => x.url); return r.ok && urls.indexOf("http://127.0.0.1:8010/api/v1/approvals") >= 0 && urls.indexOf("http://127.0.0.1:8010/api/v1/approvals") < urls.findIndex((u) => u.includes("/v1/claims?")); }, "the approvals are read before the work, and a ticket still approved publishes");
  await ok(async () => { const r = await world({ approvals: json({ ticket: null, approvals: [], truncated: false, nextBeforeSeq: null }) }).check(); return !r.ok && r.reason.includes("no approval in the brain") && actedOf(r); }, "an approval withdrawn during the run hands the ticket to a person, as someone's act");
  await ok(async () => { const r = await world({ approvals: json({ ticket: null, approvals: [approvalRow({ live: false, notLive: ["no_active_key"] })], truncated: false, nextBeforeSeq: null }) }).check(); return !r.ok && r.reason.includes("not live (no_active_key)") && actedOf(r); }, "and so does one whose decider's keys were revoked meanwhile");
  await ok(async () => { const r = await world({ nodes: [node({ description: "edited in Linear" })], text: { identifier: "SMD-9", title: BRIEFED.title, description: "edited in Linear" } }).check(); return !r.ok && r.reason.includes("its description in Linear is not the text") && r.reason.includes("description is not the one the brief carried"); }, "a description edited during the run voids the approval, and the brief's text, both said");
  await ok(async () => { try { await world({ approvals: json({}, 500) }).check(); return false; } catch (e) { return String((e as Error).message).includes("approvals couldn't be read"); } }, "approvals that can't be read throw: the brain's outage leaves the publish owed, never handed over");
  const root = mkdtempSync(join(tmpdir(), "precheck-records-"));
  try {
    const record = (run: string, startedAt: string, outcome: string | null) => {
      mkdirSync(join(root, "runs", run), { recursive: true });
      writeFileSync(join(root, "runs", run, "record.json"), JSON.stringify({ run, ticket: "SMD-9", startedAt, outcome, owed: [], steps: [] }));
    };
    record("2026-11-29T00-00-00-000Z", SINCE, null);
    const own: OwnWork = { ...OWN_WORK, dir: join(root, "runs", "2026-11-29T00-00-00-000Z") };
    const mine = await world({ own }).check();
    record("2026-11-28T00-00-00-000Z", "2026-11-28T00:00:00.000Z", "work-failure");
    const after = await world({ own }).check();
    writeFileSync(join(root, "runs", "2026-11-28T00-00-00-000Z", "record.json"), JSON.stringify({ ticket: "SMD-9", torn: true }));
    const torn = await world({ own }).check();
    await ok(() => mine.ok && !after.ok && after.reason.includes("was given before the runner's run of 2026-11-28T00:00:00.000Z on it ended (work-failure") && actedOf(after) && !torn.ok && torn.reason.includes(RUN_RECORDS_LIMIT) && !actedOf(torn), "the run's own record is left out of the last runs; another run since the approval voids it, and a record that can't be read is a read limit, no act");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  await ok(async () => { const r = await world({ text: { identifier: "SMD-10", title: BRIEFED.title, description: BRIEFED.description } }).check(); return !r.ok && r.reason.includes("couldn't be read again"); }, "another issue's text, answered for this one, is not taken for its text");
  await ok(async () => { const r = await world({ nodes: [node({ identifier: "SMD-10", assignee: { id: "u1" } }), node()] }).check(); return r.ok; }, "the board's row for this ticket is the one read, not another labelled ticket's");
  await ok(async () => { const r = await world({ nodes: [node({ identifier: "SMD-10" })] }).check(); return !r.ok && r.reason.includes("no longer on the board"); }, "a board holding only other tickets is this one gone from it");
  await ok(async () => { const r = await world({ branches: "a1a1\trefs/heads/main\nb2b2\trefs/heads/michaelharris/smd-9-by-hand\n" }).check(); return !r.ok && r.reason.includes("not nobody's work: branch michaelharris/smd-9-by-hand"); }, "a branch for the ticket pushed meanwhile is handed to a person");
  const pr = (state: string, merged_at: string | null, sha: string, login: string, created_at: string) => ({ state, merged_at, head: { sha }, base: { ref: "main" }, user: { login }, created_at });
  const retry = { branches: `a1a1\trefs/heads/main\n${HEAD}\trefs/heads/${BRANCH}\n`, openPrs: [{ number: 7, title: "[core] Fix the thing (SMD-9)", body: "", head: { ref: BRANCH }, user: { login: BOT } }], branchPrs: [pr("open", null, HEAD, BOT, "2026-11-29T01:00:00Z")] };
  await ok(async () => (await world(retry).check()).ok, "a retry after its own push and draft PR landed publishes: its branch and the App's PR are its own work");
  await ok(async () => { const r = await world({ ...retry, branchPrs: [pr("closed", null, HEAD, BOT, "2026-11-29T01:00:00Z")], openPrs: [] }).check(); return !r.ok && r.reason.includes("was merged or closed"); }, "a retry whose own PR a person closed is handed to a person");
  // The run's branch is looked up by name: a claim label naming no branch, and the branch deleted on GitHub, still find its PR.
  const unlabelled = () => json({ claims: [claim({ label: "agent-runner@mac" })], truncated: false });
  await ok(async () => { const r = await world({ claims: unlabelled(), branchPrs: [pr("closed", null, HEAD, BOT, "2026-11-29T01:00:00Z")] }).check(); return !r.ok && r.reason.includes("was merged or closed"); }, "the run's own branch is looked up by name, whatever its claim's label says, even once deleted");
  await ok(async () => (await world({ claims: unlabelled(), branchPrs: [pr("closed", "2026-11-02T00:00:00Z", "e".repeat(40), BOT, "2026-11-01T00:00:00Z")] }).check()).ok, "an earlier run's merged PR from the branch name lets a fresh run publish");
  await ok(async () => { const r = await world({ text: { identifier: "SMD-9", title: BRIEFED.title, description: BRIEFED.description, state: { name: "Done", type: "completed" } } }).check(); return !r.ok && "closed" in r && r.closed === true; }, "a ticket closed between the board read and the text read is said closed too");
  await ok(async () => { const r = await world({ nodes: [node({ assignee: { id: "u1" } })], claims: json({}, 500) }).check(); return !r.ok && r.reason.includes("assigned"); }, "a reason the ticket gives answers at once, with no read of its work: a claims outage doesn't hold it back");
  await ok(async () => {
    const w = world({ nodes: [node({ assignee: { id: "u1" } })] });
    await w.check();
    return !w.sent.some((x) => x.url.includes("/v1/claims") || x.url.includes("api.github.com"));
  }, "and it asks the brain and GitHub nothing");
  await ok(async () => {
    const token = `wc_${"a".repeat(64)}`;
    const gh = `ghp_${"b".repeat(36)}`;
    const label = `@mharris [click](https://evil.example/x) ${token} ${gh} ‮${"z".repeat(600)}`;
    const many = Array.from({ length: 50 }, (_, i) => claim({ id: `c${i}`, holder: "codex", label: `${label} ${i}` }));
    const r = await world({ claims: json({ claims: [claim(), ...many], truncated: false }) }).check();
    return !r.ok && !r.reason.includes(token) && !r.reason.includes(gh) && !r.reason.includes("‮") && r.reason.includes("and 44 more") && r.reason.length < (REASONS_SAID + 1) * (REASON_CAP + 2);
  }, "other agents' claim labels in the reasons are shown safe: tokens masked, hidden characters taken out, each capped, the rest counted");
  await ok(() => {
    const wc = `wc_${"1".repeat(30)}\u200b${"2".repeat(34)}`;
    const shapes = [wc, `lin_api_${"A".repeat(40)}`, `sk-ant-api03-${"x".repeat(40)}`, "a".repeat(64), "https://user:s3cret@example.com/x", `ghs_${"c".repeat(20)}\u200b${"d".repeat(20)}`];
    const said = sayReasons(shapes.map((x) => `a live claim by codex (${x})`));
    const beside = sayReasons([`fifty ${"9".repeat(50)}`, `OB_KEY_${"e".repeat(64)}_x`, `https://bot:p@ss@word@example.com/`, `commit ${"c0ffee12".repeat(5)}`]);
    if (beside.includes("9".repeat(50)) || beside.includes("e".repeat(64)) || beside.includes("word@example") || !beside.includes("c0ffee12".repeat(5))) return false;
    return !said.includes("1".repeat(30)) && !said.includes("2".repeat(34)) && !said.includes("d".repeat(20)) && !said.includes("A".repeat(40)) && !said.includes("x".repeat(40)) && !said.includes("a".repeat(64)) && !said.includes("s3cret") && !said.includes("c".repeat(20)) && !said.includes("\u200b");
  }, "maskSecrets takes out hidden code points first, so a zero-width space can't keep a token whole, and masks Linear and Anthropic keys, URL credentials and long hex too, not a commit id");
  await ok(() => sayReasons(["same", "same", "other"]) === "same; other", "identical reasons are said once");
  const threw = async (w: ReturnType<typeof world>, has: string): Promise<boolean> => {
    try {
      await w.check();
      return false;
    } catch (e) {
      return String((e as Error).message).includes(has);
    }
  };
  await ok(() => threw(world({ claims: json({}, 500) }), "claims couldn't be read"), "claims the brain won't answer throw: the publish is left owed, not handed over");
  await ok(() => threw(world({ tier: "canary" }), "approvals couldn't be read"), "a brain that won't answer as stable throws at the approvals, read first: the publish is left owed (SMD-5000 PR 2a)");
  await ok(() => threw(world({ claims: json({ message: "boom" }, 500) }), "list_claims answered 500"), "a claims read that fails throws too");

  console.log("a rework round's step 8: its own work exact, its ticket as when the round was taken (SMD-5327 PR 2b)");
  // The ready label's add, as the history the rework board reads holds it: the fixture adds it as the maintainer, while
  // in real use the runner's own key puts it on, by the label mirror while the ticket is in Backlog (mirror.ts, through
  // board.ts setReadyLabel, SMD-5000 PR 2b) or by its move to In Progress (board.ts moveToInProgress, SMD-5000 PR 2a),
  // which a row below holds. The rework rule reads the labels' adds for their order alone, never agent-ready's adder.
  const LABELLED = { createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z", actorId: MAINTAINER, botActor: null, addedLabelIds: ["L-ready"], updatedDescription: false, titleChanged: false };
  const READY_NODE = { createdAt: LABELLED.createdAt, updatedAt: LABELLED.updatedAt, actorId: MAINTAINER, botActor: null, addedLabelIds: ["L-ready"], updatedDescription: false, toTitle: null };
  const IDS: RoundLabelIds = { reworkLabelId: "L-rework", readyLabelId: "L-ready", handedBackLabelId: "L-back", maintainerId: MAINTAINER };
  const REWORK_ADD = { ...LABELLED, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", addedLabelIds: ["L-rework"] };
  /** The CI failure's relabel, step 0's (agent-handed-back on), before agent-rework's last add. */
  const BACK_ADD = { ...LABELLED, createdAt: "2026-11-15T00:00:00.000Z", updatedAt: "2026-11-15T00:00:00.000Z", addedLabelIds: ["L-back"] };
  /** An add, by the maintainer, of `label` at `at`, after the round was taken. */
  const addOf = (label: string, at: string) => ({ ...LABELLED, createdAt: at, updatedAt: at, addedLabelIds: [label] });
  const rrow = (over: Partial<Ticket> = {}): Ticket => row({ labelIds: ["L-ready", "L-rework"], history: [LABELLED, REWORK_ADD], historyComplete: true, ...over });
  /** The labels the round was taken with: agent-ready, or the CI failure's relabel, each with its last add and agent-rework's as they were then. */
  const READY: RoundLabels = { pair: "ready", reworkAt: Date.parse(REWORK_ADD.createdAt), pairAt: Date.parse(LABELLED.createdAt), reworkWrittenAt: Date.parse(REWORK_ADD.updatedAt), pairWrittenAt: Date.parse(LABELLED.updatedAt) };
  const BACK: RoundLabels = { pair: "handed-back", reworkAt: Date.parse(REWORK_ADD.createdAt), pairAt: Date.parse(BACK_ADD.createdAt), reworkWrittenAt: Date.parse(REWORK_ADD.updatedAt), pairWrittenAt: Date.parse(BACK_ADD.updatedAt) };
  const RW: RoundWork = { claimId: OWN, branch: BRANCH, pr: 901, startHead: HEAD, bot: BOT, since: "2026-12-10T00:00:00.000Z" };
  const ownPr = { number: 901, title: "[agent] Fix the thing (SMD-9)", body: "", head: BRANCH, author: BOT };
  const rfacts = (over: Partial<Facts> = {}, claims: ClaimsRead = { claims: [claim()], truncated: false }, endedAt: string[] = ["2026-10-01T00:00:00Z"]): Facts => facts({ branches: [{ name: BRANCH, sha: HEAD }], openPrs: [ownPr], ...over }, claims, { [BRANCH]: { open: true, merged: false, closedHeads: [], ended: endedAt.map((at) => ended(BOT, at)) } });
  const roundReasons = (over: { labels?: RoundLabels; row?: Ticket; fresh?: { title: string; description: string } | null; facts?: Facts; pr?: { state: "open" | "merged" | "closed"; head: string } } = {}): string[] => [
    ...roundTicketReasons({ briefed: BRIEFED, labels: over.labels ?? READY, row: over.row ?? rrow(), fresh: over.fresh === undefined ? { title: BRIEFED.title, description: BRIEFED.description } : over.fresh, ids: IDS }),
    ...roundWorkReasons("SMD-9", over.facts ?? rfacts(), RW, over.pr ?? { state: "open", head: HEAD }),
  ];
  await ok(() => roundReasons().length === 0, "the round's own work (the published run's claim, its open PR at the start head, its branch there) is no reason, though the PR was opened before the round");
  await ok(() => says(roundReasons({ facts: rfacts({}, { claims: [claim(), claim({ id: "claim-other", holder: "codex", label: "codex@laptop michaelharris/smd-9-x" })], truncated: false }) }), "not nobody's work: a live claim by codex") && says(roundReasons({ facts: rfacts({ branches: [{ name: BRANCH, sha: HEAD }, { name: "michaelharris/smd-9-wip", sha: "abc" }] }) }), "branch michaelharris/smd-9-wip") && says(roundReasons({ facts: rfacts({ openPrs: [ownPr, { number: 5, title: "[core] SMD-9 by hand", body: "", head: "x", author: "someone" }] }) }), "open PR 5 by someone"), "another claim, another branch, or another open PR on the work is a reason");
  await ok(() => says(roundReasons({ facts: rfacts({ openPrs: [ownPr, { ...ownPr, number: 902 }] }) }), "open PR 902") && says(roundReasons({ facts: rfacts({ openPrs: [{ ...ownPr, author: "someone" }] }) }), "open PR 901 by someone") && says(roundReasons({ facts: rfacts({ worktrees: [{ path: "/home/x/src/repo-draft", branch: BRANCH, sha: HEAD }] }) }), "worktree /home/x/src/repo-draft"), "own work is exact: the App's PR by another number, the PR's number by anyone else, and a worktree on the branch, at any commit, are reasons");
  await ok(() => says(roundReasons({ pr: { state: "open", head: "d".repeat(40) } }), "someone pushed to its branch since") && says(roundReasons({ pr: { state: "merged", head: HEAD } }), "its PR #901 was merged") && says(roundReasons({ pr: { state: "closed", head: HEAD } }), "was closed"), "a PR whose head moved off the start head, or that merged or closed, is a reason");
  await ok(() => says(roundReasons({ facts: rfacts({ branches: [{ name: BRANCH, sha: "d".repeat(40) }] }) }), `a branch named ${BRANCH}, on GitHub or in the main checkout, is at dddddddddddd, not cccccccccccc where the round started`) && says(roundReasons({ facts: rfacts({ branches: [] }) }), `its branch ${BRANCH} is gone`), "the branch moved off the start head, or gone, is a reason");
  await ok(() => {
    // GitHub's branch at the start head, and a local branch of the same name in the main checkout elsewhere: the facts can't tell which is which.
    const local = roundReasons({ facts: rfacts({ branches: [{ name: BRANCH, sha: HEAD }, { name: BRANCH, sha: "e".repeat(40) }] }) });
    return says(local, `a branch named ${BRANCH}, on GitHub or in the main checkout, is at eeeeeeeeeeee`) && !says(local, "someone pushed");
  }, "a branch of the run's name off the start head names both places it can be, and says no one pushed: a local branch in the main checkout reads alike (review pass 2)");
  await ok(() => says(roundReasons({ row: rrow({ labelIds: ["L-back", "L-rework"] }) }), "relabelled since the round was taken") && says(roundReasons({ labels: BACK }), "relabelled since the round was taken") && says(roundReasons({ row: rrow({ labelIds: ["L-ready", "L-back", "L-rework"] }) }), "both agent-ready and agent-handed-back") && roundReasons({ labels: BACK, row: rrow({ labelIds: ["L-back", "L-rework"], history: [LABELLED, BACK_ADD, REWORK_ADD] }) }).length === 0, "the label pair changed since the round was taken, either way, is a reason; the CI failure's relabel kept as it was is none");
  await ok(() => {
    const again = roundReasons({ row: rrow({ history: [LABELLED, REWORK_ADD, addOf("L-rework", "2026-12-12T00:00:00.000Z")] }) });
    const readded = roundReasons({ row: rrow({ history: [LABELLED, REWORK_ADD, addOf("L-ready", "2026-12-12T00:00:00.000Z")] }) });
    const backReadded = roundReasons({ labels: BACK, row: rrow({ labelIds: ["L-back", "L-rework"], history: [LABELLED, BACK_ADD, REWORK_ADD, addOf("L-back", "2026-12-12T00:00:00.000Z")] }) });
    return says(again, "agent-rework was added again since the round was taken") && !says(again, "added after agent-rework")
      && says(readded, "agent-ready was added after agent-rework") && says(backReadded, "agent-handed-back was added after agent-rework");
  }, "agent-rework added again mid-round is a reason; the pair's label taken off and put back after it is one, by rework.ts's order (pairOrderReasons)");
  await ok(() => {
    // The round was taken when agent-ready's last add was another: the label was taken off and put back, still before agent-rework's add.
    const moved = roundReasons({ labels: { ...READY, pairAt: Date.parse("2026-10-15T00:00:00.000Z") } });
    return says(moved, "agent-ready was taken off and added again since the round was taken") && !says(moved, "added after agent-rework") && !says(moved, "agent-rework was added again");
  }, "the pair's label added again since the round was taken is a reason even where its order against agent-rework still holds");
  await ok(() => {
    // An older add of agent-rework, before the one the round was taken on, written again since (review pass 4): every
    // add entry written at or after the last add counts toward the latest write, not only the last add's own.
    const older = { ...addOf("L-rework", "2026-11-20T00:00:00.000Z"), updatedAt: "2026-12-12T00:00:00.000Z" };
    return says(roundReasons({ row: rrow({ history: [LABELLED, older, REWORK_ADD] }) }), "agent-rework was added again since the round was taken") && roundReasons({ row: rrow({ history: [LABELLED, addOf("L-rework", "2026-11-20T00:00:00.000Z"), REWORK_ADD] }) }).length === 0;
  }, "an older add of agent-rework whose entry was written after the round was taken reads as added again; one left as it was is none (review pass 4)");
  await ok(() => {
    // Linear wrote a later change into the add's own entry: its createdAt kept, its updatedAt moved (review pass 2).
    const folded = roundReasons({ row: rrow({ history: [LABELLED, { ...REWORK_ADD, updatedAt: "2026-12-12T00:00:00.000Z" }] }) });
    const pairFolded = roundReasons({ row: rrow({ history: [{ ...LABELLED, updatedAt: "2026-11-20T00:00:00.000Z" }, REWORK_ADD] }) });
    return JSON.stringify(folded) === JSON.stringify([REWORK_ADDED_AGAIN]) && says(pairFolded, "agent-ready was taken off and added again since the round was taken") && !says(pairFolded, "agent-rework was added again");
  }, "an add's history entry written again since the round was taken (its updatedAt moved, its createdAt kept) reads as that label added again: for agent-rework the re-add reason alone, for the pair's label its own");
  await ok(() => {
    // A round taken on a ticket whose agent-ready came after agent-rework (the rule that takes a round refuses it): step 8 reads the same rule.
    const late = { ...LABELLED, createdAt: "2026-12-05T00:00:00.000Z", updatedAt: "2026-12-05T00:00:00.000Z" };
    const r = roundReasons({ labels: { ...READY, pairAt: Date.parse(late.createdAt), pairWrittenAt: Date.parse(late.updatedAt) }, row: rrow({ history: [REWORK_ADD, late] }) });
    const noBack = roundReasons({ labels: BACK, row: rrow({ labelIds: ["L-back", "L-rework"] }) });
    return says(r, "agent-ready was added after agent-rework") && !says(r, "added again since") && says(noBack, "when agent-handed-back was added can't be read");
  }, "step 8 holds the pair's label to rework.ts's order, as the rule that takes a round does: agent-ready added after agent-rework, or agent-handed-back with no add read, is a reason");
  await ok(() => JSON.stringify(roundLabelsOf(rrow(), "ready", IDS)) === JSON.stringify(READY) && roundLabelsOf(rrow({ history: [LABELLED, { ...REWORK_ADD, updatedAt: "2026-12-03T00:00:00.000Z" }] }), "ready", IDS)?.reworkWrittenAt === Date.parse("2026-12-03T00:00:00.000Z") && JSON.stringify(roundLabelsOf(rrow({ labelIds: ["L-back", "L-rework"], history: [LABELLED, BACK_ADD, REWORK_ADD] }), "handed-back", IDS)) === JSON.stringify(BACK) && roundLabelsOf(rrow({ history: [LABELLED] }), "ready", IDS) === null && roundLabelsOf(rrow(), "handed-back", IDS) === null, "roundLabelsOf records the pair and both last adds as the round is taken, or null where either can't be read");
  await ok(() => says(roundReasons({ row: rrow({ labelIds: ["L-ready"] }) }), "not labelled agent-rework") && says(roundReasons({ row: rrow({ history: [LABELLED, { ...REWORK_ADD, actorId: "someone-else" }] }) }), "agent-rework was added by someone-else") && says(roundReasons({ row: rrow({ history: [LABELLED, REWORK_ADD, { ...REWORK_ADD, createdAt: "2026-12-02T00:00:00.000Z", updatedAt: "2026-12-02T00:00:00.000Z", addedLabelIds: [], updatedDescription: true }] }) }), "description changed in the entry of agent-rework's last add"), "agent-rework taken off, added by anyone but the maintainer, or the text edited since its add, is a reason (rework.ts labelProof)");
  await ok(() => {
    // The runner's own add of agent-ready, as the label mirror (board.ts setReadyLabel) or its move to In Progress
    // (board.ts moveToInProgress) makes it: by its own user, or through an app, and agent-rework added by the maintainer
    // after it (review pass 11).
    const byRunner = [{ ...LABELLED, actorId: "U-runner" }, { ...LABELLED, actorId: null, botActor: "agent-runner" }];
    return byRunner.every((ready) => {
      const r = rrow({ history: [ready, REWORK_ADD] });
      return roundTicketReasons({ briefed: BRIEFED, labels: READY, row: r, fresh: { title: BRIEFED.title, description: BRIEFED.description }, ids: IDS }).length === 0 && JSON.stringify(roundLabelsOf(r, "ready", IDS)) === JSON.stringify(READY);
    });
  }, "agent-ready added by the runner, its own user or an app, then agent-rework by the maintainer, is no reason, and roundLabelsOf gives the pair: agent-ready's adder is never held to the maintainer (review pass 11)");
  await ok(() => says(roundReasons({ row: rrow({ stateType: "backlog", stateName: "Backlog" }) }), "not In Progress") && says(roundReasons({ row: rrow({ assigneeId: "u1" }) }), "assigned") && says(roundReasons({ row: rrow({ delegateId: "a1" }) }), "delegated") && says(roundReasons({ row: rrow({ blockers: [{ identifier: "SMD-8", stateType: "started" }] }) }), "blocked by SMD-8"), "moved out of In Progress, assigned, delegated or blocked is a reason");
  await ok(() => says(roundReasons({ fresh: { title: "Fix another thing", description: BRIEFED.description } }), "title is not") && says(roundReasons({ fresh: { title: BRIEFED.title, description: "rewritten" } }), "description is not") && says(roundReasons({ fresh: null }), "couldn't be read again"), "a title or description that isn't the brief's text, or can't be read again, is a reason");
  await ok(() => { const f = withoutRoundWork(rfacts({ openPrs: [ownPr] }), { ...RW, bot: null }); return f.openPrs.length === 1 && f.branches.length === 0; }, "with no App configured, no PR is taken for the round's own");
  await ok(() => {
    const since = roundReasons({ facts: rfacts({}, undefined, ["2026-10-01T00:00:00Z", "2026-12-11T00:00:00Z"]) });
    const odd = roundReasons({ facts: rfacts({}, undefined, ["not a time"]) });
    return says(since, `a PR from the run's branch ${BRANCH}, opened since the round began, was merged or closed`) && since[0].includes("opened since the round began") && says(odd, "opened since the round began");
  }, "a PR from the run's branch opened since the round began that merged or closed is a reason, said first; one opened before the round (the published run's time) is none, and a time that can't be read counts (workReasonsFor's rule)");
  const roundWorld = (over: { briefed?: Briefed; reworkNodes?: unknown[]; reworkLabels?: unknown[]; pr?: Awaited<ReturnType<RoundPrecheckDeps["pr"]>>; reviews?: Awaited<ReturnType<RoundPrecheckDeps["changesRequested"]>>; branches?: string; claims?: Response; openPrs?: unknown[]; text?: { identifier: string; title: string; description: string | null; state?: { name: string; type: string } } | null } = {}) => {
    const base = world({ branches: over.branches ?? `a1a1\trefs/heads/main\n${HEAD}\trefs/heads/${BRANCH}\n`, openPrs: over.openPrs ?? [{ number: 901, title: ownPr.title, body: "", head: { ref: BRANCH }, user: { login: BOT } }], ...(over.claims ? { claims: over.claims } : {}), ...(over.text !== undefined ? { text: over.text } : {}) });
    const gql = (async (query: string, variables?: Record<string, unknown>) => {
      if (query.includes("issueLabels(first: 50")) return { data: { issueLabels: { pageInfo: { hasNextPage: false }, nodes: over.reworkLabels ?? [{ id: "L-rework", name: "agent-rework", team: { key: "SMD" } }] } }, errors: [] };
      if (variables?.label === "agent-rework") return { data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: over.reworkNodes ?? [reworkNode()] } }, errors: [] };
      return (base.deps.gql as unknown as (q: string, v?: Record<string, unknown>) => Promise<unknown>)(query, variables);
    }) as unknown as Gql;
    const prReads: string[] = [];
    const reviewReads: number[] = [];
    const deps: RoundPrecheckDeps = { ...base.deps, gql, pr: async (n, branch) => { prReads.push(`${n} ${branch}`); return over.pr ?? { ok: true, state: "open", head: HEAD }; }, changesRequested: async (n) => { reviewReads.push(n); return over.reviews ?? { ok: true, by: [] }; } };
    return { check: () => preRoundPushCheck({ briefed: over.briefed ?? BRIEFED, labels: READY, own: RW }, deps), sent: base.sent, runs: base.runs, prReads, reviewReads };
  };
  /** The ticket as the rework board reads it: agent-ready, then agent-rework added by the maintainer. */
  const reworkNode = (over: Record<string, unknown> = {}) => node({ labelIds: ["L-ready", "L-rework"], history: { pageInfo: { hasNextPage: false }, nodes: [READY_NODE, { ...READY_NODE, createdAt: REWORK_ADD.createdAt, updatedAt: REWORK_ADD.updatedAt, addedLabelIds: ["L-rework"] }] }, ...over });
  await ok(async () => { const w = roundWorld(); const r = await w.check(); return r.ok && w.prReads.join() === `901 ${BRANCH}` && w.reviewReads.join() === "901"; }, "end to end: a round's ticket and work as it took them passes, its PR read by number and branch, and its reviews by number");
  await ok(async () => {
    const reworkAdd = { ...READY_NODE, createdAt: REWORK_ADD.createdAt, updatedAt: REWORK_ADD.updatedAt, addedLabelIds: ["L-rework"] };
    const runnerAdds = [{ ...READY_NODE, actorId: "U-runner" }, { ...READY_NODE, actorId: null, botActor: { name: "agent-runner", type: "application" } }];
    const answers = await Promise.all(runnerAdds.map((ready) => roundWorld({ reworkNodes: [reworkNode({ history: { pageInfo: { hasNextPage: false }, nodes: [ready, reworkAdd] } })] }).check()));
    return answers.every((r) => r.ok);
  }, "end to end: agent-ready added by the runner (the label mirror or its move; its own user, or an app), then agent-rework by the maintainer, passes step 8 (review pass 11)");
  // Review pass 5: step 8 reads the title by the rework rule (rework.ts reworkBoardReasons, text.ts hiddenInTicket since
  // review pass 9), so an emoji the brief took passes; a selector, a joiner or a line break is a hand-over.
  await ok(async () => {
    const titled = (title: string) => roundWorld({ briefed: { ...BRIEFED, title }, reworkNodes: [reworkNode({ title })], text: { identifier: "SMD-9", title, description: BRIEFED.description } }).check();
    const emoji = await titled("Fix the \u{1F6A7} banner for \u{1F469}\u{1F3FD}");
    const joiner = await titled("Fix the \u{1F468}\u{200D}\u{1F4BB} banner");
    const broken = await titled("Fix the\nbanner");
    // Review pass 9 (the maintainer's call): a text character's selector is refused, as the brief refuses it.
    const selected = await titled("Fix the \u{26A0}\u{FE0F} banner");
    return emoji.ok && [joiner, broken, selected].every((r) => !r.ok && "acted" in r && r.reason.includes("its title holds characters that don't show"));
  }, "end to end: a title with an emoji shown as one by default and a skin tone passes step 8; one with a ZWJ sequence, a text character's selector (review pass 9) or a newline is `acted`");
  // Review pass 3: step 8 reads who still requests changes, as step 0 does (github.ts changesRequested).
  await ok(async () => {
    const r = await roundWorld({ reviews: { ok: true, by: ["someone"] } }).check();
    return !r.ok && "acted" in r && r.acted === true && !("again" in r) && r.reason.includes("a review requests changes on its PR #901 (someone)");
  }, "end to end: a reviewer still requesting changes on the PR is someone's act, handed over (review pass 3)");
  await ok(async () => { try { await roundWorld({ reviews: { ok: false, detail: "GitHub answered 502" } }).check(); return false; } catch (e) { return String((e as Error).message).includes("reviews couldn't be read"); } }, "end to end: reviews that can't be read throw, so the step is left to try again (review pass 3)");
  await ok(async () => { const w = roundWorld({ reworkNodes: [reworkNode({ assignee: { id: "u1" } })] }); await w.check(); return w.reviewReads.length === 0; }, "end to end: a reason the ticket gives at once reads no reviews either");
  await ok(async () => { const r = await roundWorld({ pr: { ok: true, state: "open", head: "d".repeat(40) } }).check(); return !r.ok && "acted" in r && r.acted === true && r.reason.includes("someone pushed to its branch since"); }, "end to end: a PR head moved off the start head is someone's act");
  await ok(async () => { const r = await roundWorld({ reworkNodes: [] }).check(); return !r.ok && "acted" in r && r.reason.includes("no longer labelled agent-rework"); }, "end to end: a ticket gone from the rework board (the label taken off) is someone's act");
  await ok(async () => { const r = await roundWorld({ branches: `a1a1\trefs/heads/main\n${HEAD}\trefs/heads/${BRANCH}\nb2b2\trefs/heads/michaelharris/smd-9-by-hand\n` }).check(); return !r.ok && "acted" in r && r.reason.includes("smd-9-by-hand"); }, "end to end: another branch on the work is someone's act");
  /** Whether a world read no work: no PR read, no claim or GitHub request, and no git (the branches' ls-remote among it). */
  const readNoWork = (w: { prReads: string[]; sent: { url: string }[]; runs: string[] }): boolean => w.prReads.length === 0 && !w.sent.some((x) => x.url.includes("/v1/claims") || x.url.includes("api.github.com")) && w.runs.length === 0;
  await ok(async () => {
    const assigned = roundWorld({ reworkNodes: [reworkNode({ assignee: { id: "u1" } })] });
    const relabelled = roundWorld({ reworkNodes: [reworkNode({ labelIds: ["L-back", "L-rework"] })] });
    const r = await assigned.check();
    const rl = await relabelled.check();
    const clean = roundWorld();
    await clean.check();
    return !r.ok && "acted" in r && r.acted === true && r.reason.includes("assigned") && readNoWork(assigned)
      && !rl.ok && "acted" in rl && rl.acted === true && rl.reason.includes("relabelled since the round was taken") && readNoWork(relabelled)
      && clean.runs.some((c) => c.includes("ls-remote"));
  }, "end to end: a ticket assigned or relabelled mid-round, its work clean, is someone's act, answered at once: no PR, claim, GitHub or git read (a clean world's run does ls-remote, so the harness sees it)");
  /** A history entry of the rework board's, by the maintainer: agent-rework added at `at`, written last at `written`. */
  const reworkAddNode = (at: string, written = at) => ({ ...READY_NODE, createdAt: at, updatedAt: written, addedLabelIds: ["L-rework"] });
  /** The rework board's node with agent-rework added again mid-round, after the add the round was taken on. */
  const readded = (over: Record<string, unknown> = {}) => [reworkNode({ history: { pageInfo: { hasNextPage: false }, nodes: [READY_NODE, reworkAddNode(REWORK_ADD.createdAt), reworkAddNode("2026-12-12T00:00:00.000Z")] }, ...over })];
  await ok(async () => {
    const w = roundWorld({ reworkNodes: readded() });
    const r = await w.check();
    return !r.ok && "again" in r && r.again === true && !("acted" in r) && !("closed" in r) && r.reason.includes("agent-rework was added again") && w.prReads.join() === `901 ${BRANCH}` && w.reviewReads.join() === "901" && w.runs.some((c) => c.includes("ls-remote"));
  }, "end to end: agent-rework added again mid-round, nothing else changed in the ticket or its work, answers `again`, never `acted`: the round ends short with the label kept, no hand-over; its PR, work and reviews are read first (the maintainer's call, review pass 2; review pass 3)");
  // Review pass 3: a re-add never hides another person's act on the work.
  await ok(async () => {
    const r = await roundWorld({ reworkNodes: readded(), branches: `a1a1\trefs/heads/main\n${HEAD}\trefs/heads/${BRANCH}\nb2b2\trefs/heads/michaelharris/smd-9-by-hand\n` }).check();
    return !r.ok && "acted" in r && r.acted === true && !("again" in r) && r.reason.includes("smd-9-by-hand") && r.reason.includes("agent-rework was added again");
  }, "end to end: a re-add beside another branch on the work is `acted`, a hand-over (review pass 3)");
  await ok(async () => {
    const r = await roundWorld({ reworkNodes: readded(), pr: { ok: true, state: "open", head: "d".repeat(40) } }).check();
    return !r.ok && "acted" in r && r.acted === true && !("again" in r) && r.reason.includes("someone pushed to its branch since");
  }, "end to end: a re-add beside the PR's head moved off the start head is `acted` (review pass 3)");
  await ok(async () => {
    const merged = { ok: true as const, state: "merged" as const, head: HEAD };
    const r = await roundWorld({ reworkNodes: readded(), pr: merged }).check();
    const plain = await roundWorld({ pr: merged }).check();
    const shape = (x: typeof r) => JSON.stringify(Object.keys(x).filter((k) => k !== "reason").sort());
    return !r.ok && !plain.ok && "acted" in r && !("again" in r) && shape(r) === shape(plain) && r.reason.includes("its PR #901 was merged") && plain.reason.includes("its PR #901 was merged");
  }, "end to end: a re-add beside the PR merged answers as the merge does without it, `acted` (review pass 3)");
  await ok(async () => {
    const r = await roundWorld({ reworkNodes: readded(), reviews: { ok: true, by: ["someone"] } }).check();
    return !r.ok && "acted" in r && !("again" in r) && r.reason.includes("a review requests changes");
  }, "end to end: a re-add beside a review requesting changes is `acted` (review pass 3)");
  await ok(async () => { try { await roundWorld({ reworkNodes: readded(), pr: { ok: false, detail: "GitHub answered 502" } }).check(); return false; } catch (e) { return String((e as Error).message).includes("couldn't be read"); } }, "end to end: with a re-add, a PR that can't be read still throws (review pass 3)");
  await ok(async () => {
    const r = await roundWorld({ reworkNodes: [reworkNode({ history: { pageInfo: { hasNextPage: false }, nodes: [READY_NODE, reworkAddNode(REWORK_ADD.createdAt, "2026-12-12T00:00:00.000Z")] } })] }).check();
    const unread = await roundWorld({ text: null, reworkNodes: [reworkNode({ history: { pageInfo: { hasNextPage: false }, nodes: [READY_NODE, reworkAddNode(REWORK_ADD.createdAt), reworkAddNode("2026-12-12T00:00:00.000Z")] } })] }).check();
    return !r.ok && "again" in r && r.again === true && !unread.ok && "again" in unread && unread.reason.includes("couldn't be read again");
  }, "end to end: the add's entry written again (its updatedAt moved) answers `again` too, and so does a re-add beside a read limit alone (the text not read again)");
  await ok(async () => {
    const r = await roundWorld({ reworkNodes: readded(), claims: json({ claims: [claim()], truncated: true }) }).check();
    return !r.ok && "again" in r && r.again === true && !("acted" in r);
  }, "end to end: a re-add beside a read limit on the work alone (the claims list cut short) answers `again` (review pass 4)");
  await ok(async () => {
    const w = roundWorld({ pr: { ok: true, state: "merged", head: HEAD }, reviews: { ok: false, detail: "GitHub answered 502" } });
    const r = await w.check();
    return !r.ok && "acted" in r && r.reason.includes("its PR #901 was merged") && w.reviewReads.length === 0;
  }, "end to end: a PR merged answers so with no reviews read, so a failing reviews read can't delay it (review pass 4)");
  await ok(async () => {
    const merged = { ok: true as const, state: "merged" as const, head: HEAD };
    const outage = roundWorld({ pr: merged, claims: json({}, 500) });
    const readable = roundWorld({ pr: merged });
    const r = await outage.check();
    const plain = await readable.check();
    return !r.ok && "acted" in r && r.acted === true && !("again" in r) && r.reason.includes("its PR #901 was merged") && JSON.stringify(r) === JSON.stringify(plain) && !outage.sent.some((x) => x.url.includes("/v1/claims"));
  }, "end to end: a PR merged answers `acted` at once, its claims unread, so a brain answering 500 can't delay it; with claims readable the answer is the same (review pass 11)");
  await ok(async () => {
    const readdedAssigned = await roundWorld({ reworkNodes: [reworkNode({ assignee: { id: "u1" }, history: { pageInfo: { hasNextPage: false }, nodes: [READY_NODE, reworkAddNode(REWORK_ADD.createdAt), reworkAddNode("2026-12-12T00:00:00.000Z")] } })] }).check();
    const readdedPair = await roundWorld({ reworkNodes: [reworkNode({ history: { pageInfo: { hasNextPage: false }, nodes: [READY_NODE, reworkAddNode(REWORK_ADD.createdAt), { ...READY_NODE, createdAt: "2026-12-11T00:00:00.000Z", updatedAt: "2026-12-11T00:00:00.000Z" }, reworkAddNode("2026-12-12T00:00:00.000Z")] } })] }).check();
    return !readdedAssigned.ok && "acted" in readdedAssigned && !("again" in readdedAssigned) && readdedAssigned.reason.includes("assigned")
      && !readdedPair.ok && "acted" in readdedPair && !("again" in readdedPair) && readdedPair.reason.includes("agent-ready was taken off and added again");
  }, "end to end: a re-add beside another act (the ticket assigned, the pair's label taken off and put back) is still `acted`, a hand-over");
  await ok(async () => {
    const r = await roundWorld({ text: { identifier: "SMD-9", title: BRIEFED.title, description: BRIEFED.description, state: { name: "Done", type: "completed" } } }).check();
    return !r.ok && "closed" in r && r.closed === true && r.reason.includes("was closed (Done)") && !("acted" in r);
  }, "end to end: a ticket whose text read answers a completed state is said closed, as prePublishCheck says it");
  await ok(async () => { try { await roundWorld({ pr: { ok: false, detail: "GitHub answered 502" } }).check(); return false; } catch (e) { return String((e as Error).message).includes("couldn't be read"); } }, "end to end: a PR that can't be read throws, so the step is left to try again");
  await ok(async () => { try { await roundWorld({ reworkLabels: [] }).check(); return false; } catch (e) { return String((e as Error).message).includes("agent-rework"); } }, "end to end: a rework label that can't be found throws");

  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  if (!process.argv.slice(2).includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/precheck-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
