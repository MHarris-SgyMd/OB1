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
import { DEFAULT_LIMITS } from "./gates.ts";
import { REASON_CAP, REASONS_SAID, entityNotFound, prePublishCheck, sayReasons, ticketReasons, withoutOwnWork, workReasonsFor, type Briefed, type LeftIn, type OwnWork } from "./precheck.ts";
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
  const cfg: Config = { team: "SMD", initiative: "Initiative", maintainerLinearId: MAINTAINER, repo: "MHarris-SgyMd/OB1", githubAppId: "1", githubAppInstallationId: "2", githubAppSlug: "ob1-agent-runner", githubAppBotUserId: "3", mainCheckout: "/home/x/src/repo", restUrl: "http://127.0.0.1:8010/api", maintainerGithubLogin: null, limits: { ...DEFAULT_LIMITS } };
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
    const run: Runner = async (cmd) => ({ code: 0, stderr: "", stdout: cmd.includes("ls-remote") ? (over.branches ?? "a1a1\trefs/heads/main\n") : cmd.includes("worktree") ? "worktree /home/x/src/repo\nHEAD a1a1\nbranch refs/heads/main\n" : "a1a1 main\n" });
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
    return { check, deps, queries, sent };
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
