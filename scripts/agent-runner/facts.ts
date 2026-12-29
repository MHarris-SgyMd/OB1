/**
 * facts.ts — what the agent runner's dry run reads before it applies the selection rule (SMD-4087 cut 1): the
 * board from Linear, branches and worktrees from git, open pull requests and a branch's PRs from GitHub, and claims
 * from the stable brain's REST core. Every source is a dependency the caller hands in, so the dry run's self-check
 * runs each reader on fixtures, offline. Nothing here writes anywhere.
 *
 * Two rules hold every reader. No request that carries a credential follows a redirect, logs its headers, or
 * relaxes TLS: fetch would carry custom headers, the brain key among them, to the next origin, as
 * rest-client/index.ts found, so a redirect is answered as the failure it is. And git runs with an environment built
 * from nothing, no credential helper, https alone and no redirect, so a remote that answers 401 can never make it
 * read or erase a credential of the maintainer's.
 */

import { createHash } from "node:crypto";
import { strict, type Gql } from "../../db/linear-api.ts";
import type { Hours, Limits } from "./gates.ts";
import { CLAIMS_LIMIT, DEFAULT_BRANCH, TICKET_ID, type Branch, type BranchPrs, type Claim, type ClaimsRead, type HistoryEntry, type Neighbour, type NeighboursRead, type OpenPr, type Ticket, type Worktree } from "./select.ts";

/** Runs a command and answers its exit code and output: dry-run.ts's spawner, or a stub in the self-check. */
export type Runner = (cmd: string[], opts?: { cwd?: string }) => Promise<{ code: number; stdout: string; stderr: string }>;
/** fetch, or a stub. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * SMD-4086's two labels. Their names are fixed, not configured. Since SMD-5000 PR 2a the ready label approves nothing:
 * an approval in the brain does, and the label is read for the dry run's list of labelled tickets no approval counts for.
 */
export const READY_LABEL = "agent-ready";
export const HANDED_BACK_LABEL = "agent-handed-back";
/**
 * The label that asks for a rework round on the runner's own draft PR (SMD-5324; docs, "Responding to review"), held to
 * agent-ready's rule (rework.ts `labelProof`). Fixed, as the other two are.
 */
export const REWORK_LABEL = "agent-rework";

/** The runner's config, as dry-run.ts reads it from its file. The runner's keys live at fixed paths, not here. */
export type Config = {
  team: string;
  initiative: string;
  maintainerLinearId: string;
  /** owner/name of this repo on GitHub. */
  repo: string;
  /**
   * The runner's GitHub App (decision 13, amended 2026-11-24): its id, its installation on this repo, its slug, whose
   * `<slug>[bot]` login its PRs carry, and that bot user's id, which names it in the commits the sessions make
   * (github.ts `botIdentity`). The first three come together, null until SMD-4089 makes the App; the bot user's id
   * comes only with them, and while it is missing the sessions commit as a placeholder.
   */
  githubAppId: string | null;
  githubAppInstallationId: string | null;
  githubAppSlug: string | null;
  githubAppBotUserId: string | null;
  mainCheckout: string;
  /** The stable brain's REST core, as the host reaches it (its proxy's /api route); null until it is reachable. */
  restUrl: string | null;
  /**
   * The maintainer's GitHub login (SMD-5325): only feedback written under it on a draft PR is read for a rework round
   * (docs, "Responding to review"), and a pull request a ticket's text cites holds only when opened under it
   * (SMD-5001 PR 3, text-provenance.ts). Null until set, and while it is null no rework ticket is taken and the dry
   * run can't say of a pull request source.
   */
  maintainerGithubLogin: string | null;
  /**
   * The spending limits (SMD-4963): a run's ceilings and the day's caps, the file's optional `limits` over today's
   * values (gates.ts `parseLimits`). Always whole once read: a key the file leaves out holds its default.
   */
  limits: Limits;
  /**
   * The hours a run may start in (SMD-4962): the file's optional `hours` over the default, weekdays from 09:00 to 16:00
   * Central (gates.ts `parseHours`). Always whole once read, as the limits are.
   */
  hours: Hours;
};

/** Linear issues are read this many at a time: a page with its relations and history stays under Linear's query complexity cap. */
export const BOARD_PAGE = 10;
/** History entries read per issue (Linear answers newest first); a longer history is refused, not trusted. */
export const HISTORY_PAGE = 100;
/** Relations read per issue; more than this is refused, since an open blocker could be among the rest. */
export const RELATIONS_PAGE = 50;

/**
 * How long a request may take, in milliseconds: one to GitHub or the brain, and one to Linear. Each request's signal is
 * AbortSignal.timeout of its limit; the self-check shortens a limit to watch a stalled read end, then restores it.
 */
export const TIME_LIMITS = { request: 20_000, linear: 30_000 };

/** The request options every credentialed call carries: no redirect followed, no headers logged, TLS checked. Bun reads `verbose` and `tls`. */
export const SAFE_REQUEST = { redirect: "manual", verbose: false, tls: { rejectUnauthorized: true } } as const;

/**
 * The environment git runs with: nothing of the maintainer's, no config but the repo's own, and no prompt. `home` is an
 * empty directory. Replace refs and grafts are off, so every read sees the objects themselves: a `refs/replace/` ref in
 * the runner's bare repository would otherwise show the gate and the review one blob while the push sends another
 * (SMD-4087 cut 3b-1 review pass 4). The graft file is a path that can't exist (under /dev/null, not a directory): git
 * then reads no grafts and says nothing, where an existing empty file makes it print a deprecation hint on every
 * command, which the bundle import's one-line error then showed in place of git's real refusal (review pass 5). No
 * system attributes file (GIT_ATTR_NOSYSTEM), as no system config: a merge driver or line-ending rule there would make
 * a merge or a checkout other than the one checked (SMD-5327 PR 2c-2 review pass 2; live-run.ts LOCAL_GIT and round.ts
 * ROUND_GIT turn off the global attributes file).
 */
export function gitEnv(home: string): Record<string, string> {
  return { PATH: "/usr/bin:/bin", HOME: home, LANG: "C", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null/no-grafts", GIT_ATTR_NOSYSTEM: "1" };
}
/**
 * Arguments every git call starts with: no credential helper, https as the only transport, no redirect followed,
 * and a transfer slower than 1 kB/s for 20 s given up, so a stalled connection ends the read rather than holding it.
 */
export const GIT_SAFE = [
  "-c", "credential.helper=",
  "-c", "protocol.allow=never",
  "-c", "protocol.https.allow=always",
  "-c", "http.followRedirects=false",
  "-c", "http.lowSpeedLimit=1000",
  "-c", "http.lowSpeedTime=20",
];

type LinearIssue = {
  identifier: string;
  title: string;
  /** Asked by the ready board (APPROVED_QUERY) alone. */
  description?: string | null;
  priority: number;
  createdAt: string;
  state: { name: string; type: string };
  assignee: { id: string } | null;
  delegate: { id: string } | null;
  labelIds: string[];
  inverseRelations: { pageInfo: { hasNextPage: boolean }; nodes: { type: string; issue: { identifier: string; state: { type: string } } }[] };
  /** Asked by the rework board (BOARD_QUERY) alone. */
  history?: {
    pageInfo: { hasNextPage: boolean };
    nodes: {
      createdAt: string;
      updatedAt: string;
      actorId: string | null;
      botActor: { name: string | null; type: string | null } | null;
      addedLabelIds: string[] | null;
      updatedDescription: boolean | null;
      toTitle: string | null;
    }[];
  };
};

/** The initiative by its exact name: it must exist once. */
export const INITIATIVE_QUERY = `query($name: String!) { initiatives(first: 2, filter: { name: { eq: $name } }) { nodes { id name } } }`;
/** SMD-4086's labels, on the team alone. */
export const LABELS_QUERY = `query($team: String!, $names: [String!]) {
  issueLabels(first: 10, filter: { team: { key: { eq: $team } }, name: { in: $names } }) { nodes { id name } }
}`;
/**
 * The rework board (readReworkBoard): every open ticket of the team carrying the label `$label` (agent-rework), in a
 * project of the initiative, with its history, which rework.ts `labelProof` reads (the ready board reads by approval
 * since SMD-5000 PR 2a: APPROVED_QUERY).
 */
export const BOARD_QUERY = `query($team: String!, $label: String!, $initiative: ID!, $after: String) {
  issues(first: ${BOARD_PAGE}, after: $after, filter: {
    team: { key: { eq: $team } },
    labels: { some: { name: { eq: $label } } },
    project: { initiatives: { some: { id: { eq: $initiative } } } },
    state: { type: { nin: ["completed", "canceled", "duplicate"] } }
  }) {
    pageInfo { hasNextPage endCursor }
    nodes {
      identifier title priority createdAt
      state { name type }
      assignee { id }
      delegate { id }
      labelIds
      inverseRelations(first: ${RELATIONS_PAGE}) { pageInfo { hasNextPage } nodes { type issue { identifier state { type } } } }
      history(first: ${HISTORY_PAGE}) {
        pageInfo { hasNextPage }
        nodes { createdAt updatedAt actorId botActor { name type } addedLabelIds updatedDescription toTitle }
      }
    }
  }
}`;

/** The fields the ready board reads of each ticket: BOARD_QUERY's, with the description and no history. */
const APPROVED_FIELDS = `identifier title description priority createdAt
      state { name type }
      assignee { id }
      delegate { id }
      labelIds
      inverseRelations(first: ${RELATIONS_PAGE}) { pageInfo { hasNextPage } nodes { type issue { identifier state { type } } } }`;

/**
 * The ready board (SMD-5000 PR 2a): the open tickets of the team, in a project of the initiative, whose numbers are
 * among `$numbers`, the tickets the brain holds an open approval for. The description is read so its hash can be held
 * to an approval's; the history isn't (the approval binds the text, not the label's adds).
 */
export const APPROVED_QUERY = `query($team: String!, $numbers: [Float!], $initiative: ID!, $after: String) {
  issues(first: ${BOARD_PAGE}, after: $after, filter: {
    team: { key: { eq: $team } },
    number: { in: $numbers },
    project: { initiatives: { some: { id: { eq: $initiative } } } },
    state: { type: { nin: ["completed", "canceled", "duplicate"] } }
  }) {
    pageInfo { hasNextPage endCursor }
    nodes { ${APPROVED_FIELDS} }
  }
}`;

/**
 * The Backlog tickets of the team carrying the ready label in a project of the initiative, by identifier alone (the dry
 * run's list). Backlog alone: a ticket the runner took carries the label in another state (board.ts `moveToInProgress`),
 * and is no ticket to ask an approval for (review pass 2).
 */
export const LABELLED_QUERY = `query($team: String!, $label: String!, $initiative: ID!, $after: String) {
  issues(first: 100, after: $after, filter: {
    team: { key: { eq: $team } },
    labels: { some: { name: { eq: $label } } },
    project: { initiatives: { some: { id: { eq: $initiative } } } },
    state: { type: { eq: "backlog" } }
  }) {
    pageInfo { hasNextPage endCursor }
    nodes { identifier state { name } labels(first: 50) { nodes { name } } }
  }
}`;

/** Numbers asked of Linear in one ready-board read: the filter's list stays short. */
export const APPROVED_CHUNK = 100;

/** sha256 of a text as UTF-8, hex: as migration 174 hashes board-sync's copy (`convert_to(…, 'UTF8')`). */
export const sha256Text = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/**
 * The agent-rework label by its name at any level, each with its team (null for a workspace label), as the board's
 * query matches it by name (SMD-5325 review pass 2): the reader keeps the team's and the workspace's.
 */
export const REWORK_LABEL_QUERY = `query($name: String!) {
  issueLabels(first: 50, filter: { name: { eq: $name } }) { pageInfo { hasNextPage } nodes { id name team { key } } }
}`;

/**
 * One Linear issue as the selection rule reads it. Its blockers are the issues whose relation to it is "blocks". Its
 * text's hashes are of the title and of the description as Linear answered them, none as "" (migration 174's
 * `coalesce`); a read that asked for no description gives none. A read that asked for no history holds none, not whole.
 */
export function toTicket(i: LinearIssue): Ticket {
  const history: HistoryEntry[] = (i.history?.nodes ?? []).map((h) => ({
    createdAt: h.createdAt,
    updatedAt: h.updatedAt ?? h.createdAt,
    actorId: h.actorId,
    botActor: h.botActor ? (h.botActor.name ?? h.botActor.type ?? "a bot") : null,
    addedLabelIds: h.addedLabelIds ?? [],
    updatedDescription: h.updatedDescription === true,
    titleChanged: h.toTitle !== null && h.toTitle !== undefined,
  }));
  return {
    identifier: i.identifier,
    title: i.title,
    titleSha256: sha256Text(i.title),
    descriptionSha256: "description" in i ? sha256Text(i.description ?? "") : null,
    priority: i.priority,
    createdAt: i.createdAt,
    stateType: i.state.type,
    stateName: i.state.name,
    assigneeId: i.assignee?.id ?? null,
    delegateId: i.delegate?.id ?? null,
    labelIds: i.labelIds ?? [],
    history,
    historyComplete: i.history ? !i.history.pageInfo.hasNextPage : false,
    blockers: i.inverseRelations.nodes.filter((r) => r.type === "blocks").map((r) => ({ identifier: r.issue.identifier, stateType: r.issue.state.type })),
    blockersComplete: !i.inverseRelations.pageInfo.hasNextPage,
  };
}

/** The board as readBoard answers it: the two labels' ids, the approved tickets it read, and the initiative's id. */
export type Board = { readyLabelId: string; handedBackLabelId: string; tickets: Ticket[]; initiativeId: string };

/**
 * The two labels' ids, the open tickets in the initiative's projects among `approved` (the tickets the brain holds an
 * open approval for: SMD-5000 PR 2a; none asked, none read), and the initiative's id, which the rework board reads by
 * (SMD-5325) without asking for it again. A ticket of another team is not this board's, and is not asked. The ready
 * label is still resolved: the dry run lists the tickets carrying it (readLabelled), and the tick mirrors approvals onto it
 * (mirror.ts, SMD-5000 PR 2b).
 */
export async function readBoard(gql: Gql, cfg: Config, approved: string[] = []): Promise<Board> {
  const initiatives = await strict<{ initiatives: { nodes: { id: string }[] } }>(gql, INITIATIVE_QUERY, { name: cfg.initiative });
  if (initiatives.initiatives.nodes.length !== 1) throw new Error(`Linear has ${initiatives.initiatives.nodes.length} initiatives of the configured name, not one`);
  const initiative = initiatives.initiatives.nodes[0].id;
  const labels = await strict<{ issueLabels: { nodes: { id: string; name: string }[] } }>(gql, LABELS_QUERY, { team: cfg.team, names: [READY_LABEL, HANDED_BACK_LABEL] });
  const idOf = (name: string): string => {
    const hits = labels.issueLabels.nodes.filter((l) => l.name === name);
    if (hits.length !== 1) throw new Error(`team ${cfg.team} has ${hits.length} labels named ${name}, not one (SMD-4086 makes it)`);
    return hits[0].id;
  };
  const readyLabelId = idOf(READY_LABEL);
  const handedBackLabelId = idOf(HANDED_BACK_LABEL);
  const numbers = [...new Set(approved.map((id) => TICKET_ID.exec(id)).filter((m): m is RegExpExecArray => m !== null && m[1].toUpperCase() === cfg.team.toUpperCase()).map((m) => Number(m[2])))].sort((a, b) => a - b);
  const tickets: Ticket[] = [];
  for (let at = 0; at < numbers.length; at += APPROVED_CHUNK) {
    let after: string | null = null;
    for (let page = 0; ; page++) {
      if (page >= 50) throw new Error(`more than ${50 * BOARD_PAGE} approved tickets in one read: the runner reads no further`);
      type Page = { issues: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: LinearIssue[] } };
      const data: Page = await strict<Page>(gql, APPROVED_QUERY, { team: cfg.team, numbers: numbers.slice(at, at + APPROVED_CHUNK), initiative, after });
      tickets.push(...data.issues.nodes.map(toTicket));
      if (!data.issues.pageInfo.hasNextPage) break;
      after = data.issues.pageInfo.endCursor;
    }
  }
  return { readyLabelId, handedBackLabelId, tickets, initiativeId: initiative };
}

/**
 * The identifiers of the open tickets in the initiative's projects carrying the ready label (SMD-5000 PR 2a: the dry
 * run names those no approval counts for, the maintainer's "no bridge" pick of 2026-12-17).
 */
export async function readLabelled(gql: Gql, cfg: Config, initiative: string): Promise<string[]> {
  type Node = { identifier: string; state?: { name?: string } | null; labels?: { nodes?: { name?: string }[] } | null };
  type Page = { issues: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Node[] } };
  // The state named Backlog alone, as the selection's board check and the mirror read Backlog (SMD-5000 PR 2b review
  // pass 1: a backlog-type state of another name was listed, and the mirror read it again every tick to no end). And
  // none handed back to a person: the mirror leaves those alone, and listed they were read again every tick to no write
  // (review pass 2).
  const listed = (n: Node): boolean => n.state?.name === "Backlog" && !(n.labels?.nodes ?? []).some((l) => l.name === HANDED_BACK_LABEL);
  const out: string[] = [];
  let after: string | null = null;
  for (let page = 0; page < 20; page++) {
    const data: Page = await strict<Page>(gql, LABELLED_QUERY, { team: cfg.team, label: READY_LABEL, initiative, after });
    out.push(...data.issues.nodes.filter(listed).map((n) => n.identifier));
    if (!data.issues.pageInfo.hasNextPage) return out;
    after = data.issues.pageInfo.endCursor;
  }
  throw new Error(`more than 2000 tickets labelled ${READY_LABEL}: the dry run reads no further`);
}

/**
 * The agent-rework label's id and every open ticket carrying it (SMD-5325), read with BOARD_QUERY itself: every open
 * state, so a ticket labelled in Todo or Backlog is said with its state's reason (review pass 5). In the initiative
 * readBoard found (`initiative`, its id: review pass 1, not asked again). The label is the team's or the workspace's
 * (review pass 2), and the maintainer's to make, so none of the name, or more than one, is no failure: `note` says so,
 * and no ticket is read. Any other read that fails throws, as readBoard's do.
 */
export async function readReworkBoard(gql: Gql, cfg: Config, initiative: string): Promise<{ reworkLabelId: string | null; note: string | null; tickets: Ticket[] }> {
  const labels = await strict<{ issueLabels: { pageInfo: { hasNextPage: boolean }; nodes: { id: string; name: string; team: { key: string } | null }[] } }>(gql, REWORK_LABEL_QUERY, { name: REWORK_LABEL });
  // Another team's label of the name is not this team's; one Linear answers with no team is the workspace's.
  const hits = labels.issueLabels.nodes.filter((l) => l.name === REWORK_LABEL && (l.team === null || l.team?.key === cfg.team));
  if (hits.length !== 1 || labels.issueLabels.pageInfo.hasNextPage) {
    const why = labels.issueLabels.pageInfo.hasNextPage ? `Linear has more labels named ${REWORK_LABEL} than the dry run reads` : hits.length === 0 ? `neither team ${cfg.team} nor the workspace has a label named ${REWORK_LABEL} yet (the maintainer makes it)` : `team ${cfg.team} and the workspace have ${hits.length} labels named ${REWORK_LABEL}, not one`;
    return { reworkLabelId: null, note: `${why}, so no rework ticket is read`, tickets: [] };
  }
  const tickets: Ticket[] = [];
  let after: string | null = null;
  for (let page = 0; page < 50; page++) {
    type Page = { issues: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: LinearIssue[] } };
    const data: Page = await strict<Page>(gql, BOARD_QUERY, { team: cfg.team, label: REWORK_LABEL, initiative, after });
    tickets.push(...data.issues.nodes.map(toTicket));
    if (!data.issues.pageInfo.hasNextPage) return { reworkLabelId: hits[0].id, note: null, tickets };
    after = data.issues.pageInfo.endCursor;
  }
  throw new Error(`more than ${50 * BOARD_PAGE} tickets labelled ${REWORK_LABEL}: the dry run reads no further`);
}

/** Each non-empty line of `out` as `shape` reads it; a line it can't read is an error, never a branch dropped (a dropped branch would hold nothing). */
function parseLines(out: string, shape: RegExp, what: string): Branch[] {
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = shape.exec(l);
      if (!m) throw new Error(`${what} answered a line the dry run can't read: ${l.slice(0, 80)}`);
      return { name: m[2], sha: m[1] };
    });
}

/** `git ls-remote --heads` output: each branch and its commit. */
export function parseLsRemote(out: string): Branch[] {
  return parseLines(out, /^([0-9a-f]+)\trefs\/heads\/(.+)$/, "git ls-remote");
}

/**
 * `git for-each-ref --format='%(objectname) %(refname:lstrip=2)' refs/heads` output: each local branch and its commit.
 * `lstrip=2` gives the name whole; `refname:short` turns it into `heads/<name>` when a tag shares it.
 */
export function parseLocalBranches(out: string): Branch[] {
  return parseLines(out, /^([0-9a-f]+) (.+)$/, "git for-each-ref");
}

/**
 * `git worktree list --porcelain` output: each worktree's path, its branch when it is on one, and its commit. A block
 * with no worktree line is an error, never a worktree dropped.
 */
export function parseWorktrees(out: string): Worktree[] {
  const trees: Worktree[] = [];
  for (const block of out.split(/\n\s*\n/)) {
    if (!block.trim()) continue;
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    if (!path) throw new Error(`git worktree list answered a block the dry run can't read: ${block.trim().slice(0, 80)}`);
    trees.push({ path, branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? null, sha: /^HEAD ([0-9a-f]+)$/m.exec(block)?.[1] ?? null });
  }
  return trees;
}

/**
 * Branches on this repo, read from GitHub with `ls-remote` from outside any repository (so no repository's config
 * applies) and no local fetch; and the main checkout's local branches and worktrees. The runner's App pushes to this
 * repo, so its branches are among these.
 */
export async function readBranches(run: Runner, cfg: Config): Promise<{ branches: Branch[]; worktrees: Worktree[] }> {
  const must = async (cmd: string[], cwd?: string): Promise<string> => {
    const r = await run(cmd, cwd ? { cwd } : undefined);
    if (r.code !== 0) throw new Error(`git ${cmd.slice(1 + GIT_SAFE.length).join(" ")} exited ${r.code}: ${r.stderr.trim().slice(0, 300)}`);
    return r.stdout;
  };
  const branches: Branch[] = [];
  branches.push(...parseLsRemote(await must(["git", ...GIT_SAFE, "ls-remote", "--heads", `https://github.com/${cfg.repo}.git`], "/")));
  branches.push(...parseLocalBranches(await must(["git", ...GIT_SAFE, "-C", cfg.mainCheckout, "for-each-ref", "--format=%(objectname) %(refname:lstrip=2)", "refs/heads"])));
  const worktrees = parseWorktrees(await must(["git", ...GIT_SAFE, "-C", cfg.mainCheckout, "worktree", "list", "--porcelain"]));
  return { branches, worktrees };
}

/** A GET to GitHub's REST API: JSON, the runner's user agent, the token when there is one, no redirect, the time limit. */
export const githubInit = (token: string | null): RequestInit => ({
  ...SAFE_REQUEST,
  headers: { Accept: "application/vnd.github+json", "User-Agent": "agent-runner-dry-run", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  signal: AbortSignal.timeout(TIME_LIMITS.request),
});

/** What jsonOf answers for a body that isn't JSON, so a body that is the JSON `null` reads as itself. */
export const NOT_JSON = Symbol("not JSON");

/**
 * A response's JSON, or NOT_JSON when its body isn't JSON. Never the parser's message: it quotes the body, which can
 * hold anything a server chose to send back, a key among it.
 */
export async function jsonOf(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return NOT_JSON;
  }
}

/** A GitHub answer's list, or an error that says only what came instead: no JSON, or JSON that isn't a list. */
async function githubList(res: Response, what: string): Promise<unknown[]> {
  const body = await jsonOf(res);
  if (body === NOT_JSON) throw new Error(`GitHub answered a body that isn't JSON (${what})`);
  if (!Array.isArray(body)) throw new Error(`GitHub answered JSON that isn't a list (${what})`);
  return body;
}

/** GitHub's refusal as an error, naming a spent rate limit as what it is. */
export function githubError(res: Response, what: string): Error {
  if ((res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0") {
    return new Error(`GitHub's rate limit is spent (${what}): a token in the runner's github.token raises it from 60 requests an hour`);
  }
  return new Error(`GitHub answered ${res.status} (${what})`);
}

/** Every open pull request on this repo, with its number, title, body, head branch and author; a public repo needs no token. */
export async function readOpenPrs(fetchImpl: Fetch, cfg: Config, token: string | null): Promise<OpenPr[]> {
  const prs: OpenPr[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await fetchImpl(`https://api.github.com/repos/${cfg.repo}/pulls?state=open&per_page=100&page=${page}`, githubInit(token));
    if (!res.ok) throw githubError(res, "listing open pull requests");
    const rows = (await githubList(res, "listing open pull requests")) as { number: number; title: string; body: string | null; head: { ref: string }; user: { login: string } | null }[];
    prs.push(...rows.map((r) => ({ number: r.number, title: r.title, body: r.body ?? "", head: r.head.ref, author: r.user?.login ?? "" })));
    if (rows.length < 100) return prs;
  }
  throw new Error("1,000 or more open pull requests: the dry run reads no further");
}

/** A pull request as a branch's lookup reads it. */
type PrRow = { state: string; merged_at: string | null; head: { sha: string }; base: { ref: string }; created_at?: string };

/**
 * The pull requests whose head is `branch` in this repo's owner's account, read page by page: whether any is open,
 * and of those into DEFAULT_BRANCH, whether any merged and the head commits of the merged and closed ones; null when
 * there is none. GitHub ignores a `head` filter with no owner and lists every PR, so the owner is always given. A PR
 * from another account's copy reads as none, which holds the work.
 */
export async function readBranchPrs(fetchImpl: Fetch, cfg: Config, token: string | null, branch: string): Promise<BranchPrs | null> {
  const owner = cfg.repo.split("/")[0];
  const rows: PrRow[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await fetchImpl(`https://api.github.com/repos/${cfg.repo}/pulls?state=all&per_page=100&head=${encodeURIComponent(`${owner}:${branch}`)}&page=${page}`, githubInit(token));
    if (!res.ok) throw githubError(res, `the pull requests of ${branch}`);
    const got = (await githubList(res, `the pull requests of ${branch}`)) as PrRow[];
    rows.push(...got);
    if (got.length < 100) {
      if (!rows.length) return null;
      const intoDefault = rows.filter((r) => r.state !== "open" && r.base?.ref === DEFAULT_BRANCH);
      return {
        open: rows.some((r) => r.state === "open"),
        merged: intoDefault.some((r) => r.merged_at),
        closedHeads: intoDefault.map((r) => r.head.sha),
        ended: rows.filter((r) => r.state !== "open").map((r) => ({ createdAt: typeof r.created_at === "string" ? r.created_at : "" })),
      };
    }
  }
  throw new Error(`1,000 or more pull requests from ${branch}: the dry run reads no further`);
}

/**
 * Each ticket's claims from the stable brain's REST core, or one reason none can be read: no REST URL or key yet,
 * a brain that doesn't say it is stable, or one with no claim operations (before v2.0.0). The key goes in the
 * `x-brain-key` header, never the URL, and no request follows a redirect.
 */
export async function readClaims(fetchImpl: Fetch, cfg: Config, key: string | null, tickets: string[]): Promise<Map<string, ClaimsRead> | { unreadable: string }> {
  if (!cfg.restUrl) return { unreadable: "the config names no REST URL for the stable brain" };
  if (!key) return { unreadable: "there is no brain key in the runner's directory (SMD-4089)" };
  const base = cfg.restUrl.replace(/\/+$/, "");
  const init = (): RequestInit => ({ ...SAFE_REQUEST, headers: { "x-brain-key": key, Accept: "application/json" }, signal: AbortSignal.timeout(TIME_LIMITS.request) });
  const brain = await fetchImpl(`${base}/v1/brain`, init());
  if (!brain.ok) return { unreadable: `${base}/v1/brain answered ${brain.status}` };
  const brainBody = await jsonOf(brain);
  if (brainBody === NOT_JSON) return { unreadable: `${base}/v1/brain answered a body that isn't JSON` };
  if (brainBody === null || typeof brainBody !== "object") return { unreadable: `${base}/v1/brain answered JSON that isn't an object` };
  const tier = (brainBody as { tier?: string | null }).tier ?? null;
  if (tier !== "stable") return { unreadable: `the brain at ${base} says its tier is ${tier ?? "unset"}, not stable` };
  const out = new Map<string, ClaimsRead>();
  for (const ticket of tickets) {
    const res = await fetchImpl(`${base}/v1/claims?ticket=${encodeURIComponent(ticket)}&include_ended=true&limit=${CLAIMS_LIMIT}`, init());
    if (res.status === 404) return { unreadable: `${base} has no claim operations (stable before v2.0.0)` };
    if (!res.ok) {
      out.set(ticket, { unreadable: `list_claims answered ${res.status}` });
      continue;
    }
    const body = await jsonOf(res);
    const read = typeof body === "object" ? (body as { claims?: Claim[]; truncated?: boolean } | null) : null;
    out.set(ticket, read && Array.isArray(read.claims) && typeof read.truncated === "boolean" ? { claims: read.claims, truncated: read.truncated } : { unreadable: body === NOT_JSON ? "list_claims answered a body that isn't JSON" : "list_claims answered in a shape the dry run doesn't know" });
  }
  return out;
}

/**
 * Whether the stable brain's board-sync is current, from `/v1/brain`'s worker heartbeats (server-portable/brain-info.ts
 * WorkerHeartbeat): null when it is, else why not. Current is a board-sync row neither stale (older than three of its
 * intervals) nor ended (a stopped pass ends the row, brain-info.ts), whose last pass ended ok: one that failed, or none
 * yet since board-sync started, leaves the links as they were (review pass 1); and not holding on Linear's rate limit
 * (`limited`). The neighbour check reads links board-sync copied, so links it stopped copying say nothing of the board
 * now (SMD-5137 PR 3a, the maintainer's call of 2026-12-13).
 */
export function boardSyncStale(brain: unknown): string | null {
  const workers = (brain as { database?: { workers?: { heartbeats?: unknown } } } | null)?.database?.workers;
  const beats = workers?.heartbeats;
  if (!Array.isArray(beats)) return "the brain's answer carries no worker heartbeats, so board-sync's state can't be read";
  const sync = beats.filter((b) => b !== null && typeof b === "object" && (b as { worker?: unknown }).worker === "board-sync") as { stale?: unknown; ended?: unknown; outcome?: unknown }[];
  if (sync.length === 0) return "the brain has no board-sync heartbeat: board-sync isn't running there";
  const b = sync[0];
  if (b.stale !== false) return "board-sync's heartbeat is stale, so the links it copied may be old";
  if (b.ended !== false) return "board-sync has stopped, so the links it copied may be old";
  if (b.outcome === "failed") return "board-sync's last pass failed, so the links it copied may be old";
  if (b.outcome !== "ok") return "board-sync has finished no pass since it started, so the links it copied may be old";
  // A hold on Linear's rate limit: board-sync re-stamps its row alive with its last pass failed, which the check above
  // reads, and clears `limited` only when a pass after the hold ends ok (db/sync-linear.ts triggerPasses). So while the
  // field is on the row, past its time or not, no pass has copied the links since the hold began: a row saying both
  // ok and limited is read as held (review pass 4: pass 3 let a hold past its time count as current).
  const limited = (b as { limited?: { until?: unknown } }).limited;
  if (limited !== undefined && limited !== null) return `board-sync is holding on Linear's rate limit${typeof limited.until === "string" ? ` until ${limited.until}` : ""}, so the links it copied may be old`;
  return null;
}

/**
 * A relation as `claimed_neighbours` words one: a lower-case word of letters, digits, `_` and `-`. A word the rule
 * doesn't know is still read, and said as it came (review pass 1: a narrower pattern refused a whole answer, live
 * claims and all, which the rule then took as a check that couldn't run).
 */
const RELATION = /^[a-z][a-z0-9_-]{0,39}$/;

/** One neighbour of `claimed_neighbours`' answer, or null when it isn't the shape the rule reads. */
function neighbourOf(v: unknown): Neighbour | null {
  if (v === null || typeof v !== "object") return null;
  const n = v as { key?: unknown; relation?: unknown; via?: unknown; claims?: unknown };
  if (typeof n.key !== "string" || !TICKET_ID.test(n.key) || typeof n.relation !== "string" || !RELATION.test(n.relation) || !Array.isArray(n.claims)) return null;
  let via: Neighbour["via"] = null;
  if (n.via !== null) {
    const w = n.via as { key?: unknown; relation?: unknown } | undefined;
    if (!w || typeof w !== "object" || typeof w.key !== "string" || !TICKET_ID.test(w.key) || typeof w.relation !== "string" || !RELATION.test(w.relation)) return null;
    via = { key: w.key, relation: w.relation };
  }
  const claims: Neighbour["claims"] = [];
  for (const c of n.claims as unknown[]) {
    const o = c as { holder?: unknown; piece?: unknown; state?: unknown; expiresAt?: unknown } | null;
    if (!o || typeof o !== "object" || typeof o.holder !== "string" || (o.piece !== null && typeof o.piece !== "string") || typeof o.state !== "string" || typeof o.expiresAt !== "string") return null;
    claims.push({ holder: o.holder, piece: o.piece as string | null, state: o.state, expiresAt: o.expiresAt });
  }
  return { key: n.key, relation: n.relation, via, claims };
}

/**
 * Each candidate's claimed neighbours from the stable brain's `claimed_neighbours` (`GET /v1/claims/neighbours`,
 * SMD-5137), or why the check could not run, for every ticket at once or for one: no REST URL or key, a brain that
 * doesn't say it is stable, board-sync not current (boardSyncStale), no route (the REST core's `NO_ROUTE`: a release
 * before SMD-5137 PR 1), or a read that failed or came back in a shape the rule doesn't read. A check that could not
 * run holds no ticket (select.ts neighbourReasons). `known` absent or null reads as null, which the rule holds. A
 * request that throws, or a body that stalls, ends the reads: each ticket after it says so, unasked. The key goes in
 * the `x-brain-key` header, never the URL, and no request follows a redirect.
 */
export async function readNeighbours(fetchImpl: Fetch, cfg: Config, key: string | null, tickets: string[]): Promise<Map<string, NeighboursRead>> {
  const out = new Map<string, NeighboursRead>();
  const all = (why: string): Map<string, NeighboursRead> => {
    for (const t of tickets) out.set(t, { notRun: why });
    return out;
  };
  if (!tickets.length) return out;
  if (!cfg.restUrl) return all("the config names no REST URL for the stable brain");
  if (!key) return all("there is no brain key in the runner's directory (SMD-4089)");
  const base = cfg.restUrl.replace(/\/+$/, "");
  const init = (): RequestInit => ({ ...SAFE_REQUEST, headers: { "x-brain-key": key, Accept: "application/json" }, signal: AbortSignal.timeout(TIME_LIMITS.request) });
  // A request that throws (a timeout, a connection refused) is a check that could not run, never the selection's
  // failure: the claims read before this one already answered.
  const failed = (e: unknown): string => {
    const name = e !== null && typeof e === "object" && typeof (e as { name?: unknown }).name === "string" ? (e as { name: string }).name : "an error";
    return `the request failed (${name === "TimeoutError" ? `no answer in ${TIME_LIMITS.request / 1000} s` : name})`;
  };
  let brainBody: unknown;
  try {
    const brain = await fetchImpl(`${base}/v1/brain`, init());
    if (!brain.ok) return all(`${base}/v1/brain answered ${brain.status}`);
    brainBody = await jsonOf(brain);
  } catch (e) {
    return all(`${base}/v1/brain: ${failed(e)}`);
  }
  if (brainBody === NOT_JSON || brainBody === null || typeof brainBody !== "object") return all(`${base}/v1/brain answered ${brainBody === NOT_JSON ? "a body that isn't JSON" : "JSON that isn't an object"}`);
  const tier = (brainBody as { tier?: string | null }).tier ?? null;
  if (tier !== "stable") return all(`the brain at ${base} says its tier is ${tier ?? "unset"}, not stable`);
  const stale = boardSyncStale(brainBody);
  if (stale) return all(stale);
  // A request that throws ends the reads: the rest would each wait out the same time limit, so they say the earlier
  // failure (review pass 1: thirty candidates behind a hung brain held the tick ten minutes).
  let broken: string | null = null;
  for (const ticket of tickets) {
    if (broken) {
      out.set(ticket, { notRun: `an earlier claimed_neighbours read failed (${broken}), so this one wasn't asked` });
      continue;
    }
    let body: unknown;
    try {
      const res = await fetchImpl(`${base}/v1/claims/neighbours?ticket=${encodeURIComponent(ticket)}`, init());
      // The body is read here, inside the try: a body that stalls after its headers throws the time limit's error
      // here, and ends the reads as a request that throws does (review pass 2: jsonOf read it as not JSON, and the
      // reads went on, a time limit each).
      const text = await res.text();
      try {
        body = JSON.parse(text);
      } catch {
        body = NOT_JSON;
      }
      // No route is the REST core's own refusal of a path it doesn't serve (404 `NO_ROUTE`, or 405 for a path it
      // serves another method on): a brain before the release carrying the route. It is said for this ticket and
      // every one not yet read, and never overwrites a read made. Any other 404, a proxy's own, is this ticket's
      // alone (review passes 1 and 2: a 404 had been read as no route by its place in the loop).
      const code = res.status === 404 && body !== null && typeof body === "object" ? (body as { code?: unknown }).code : undefined;
      if (code === "NO_ROUTE" || res.status === 405) {
        for (const t of tickets) if (!out.has(t)) out.set(t, { notRun: `${base} has no claimed_neighbours route (a release before SMD-5137)` });
        return out;
      }
      if (!res.ok) {
        out.set(ticket, { notRun: `claimed_neighbours answered ${res.status}` });
        continue;
      }
    } catch (e) {
      broken = failed(e);
      out.set(ticket, { notRun: `claimed_neighbours: ${broken}` });
      continue;
    }
    const o = body !== NOT_JSON && body !== null && typeof body === "object" ? (body as { known?: unknown; neighbours?: unknown }) : null;
    const neighbours = o && Array.isArray(o.neighbours) ? o.neighbours.map(neighbourOf) : null;
    if (!o || !neighbours || neighbours.some((n) => n === null) || (o.known !== undefined && o.known !== null && typeof o.known !== "boolean")) {
      out.set(ticket, { notRun: body === NOT_JSON ? "claimed_neighbours answered a body that isn't JSON" : "claimed_neighbours answered in a shape the runner doesn't read" });
      continue;
    }
    out.set(ticket, { known: typeof o.known === "boolean" ? o.known : null, neighbours: neighbours as Neighbour[] });
  }
  return out;
}
