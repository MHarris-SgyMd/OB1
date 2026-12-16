/**
 * lib/restore.mjs — the restore after a compaction (SMD-5217): what the brain's work claims and GitHub say NOW about
 * the tickets and PRs a Claude Code session named before its context was compacted, printed into the next window.
 *
 * Why: a compaction replaces the context with a prose summary, and the session goes on from that prose alone. SMD-5185's
 * census of 416 real summaries found a third of those written after claims began name a ticket another worktree holds
 * under a live claim, and nothing in the summary says so; a few name a PR whose state another session changed unseen.
 * On 2026-12-12 that led a session to offer another session's held work as its own options.
 *
 * When: Claude Code's SessionStart hook with the `compact` source, whose plain stdout the harness adds to the next
 * window's context. It runs BEFORE the summary exists — the order, probed on Claude Code 2.1.347 against a mock of
 * the Messages API, is PreCompact, SessionStart(compact), PostCompact; SessionStart's input carries no summary and the
 * transcript holds none yet, and PostCompact, which is handed the summary, can add no context (SMD-5217's ticket). So
 * the restore reads the text the summary is written from: the transcript since the previous compaction, that
 * compaction's summary included — a superset of what the new summary can name.
 *
 * What: for each ticket named there that a live claim holds, whose the claim is — this worktree (its token is in
 * `.work-claims/`), a worktree of this one's name with no token here, this session with no token here (each of those
 * two a group of its own: not this worktree's), another worktree (by the place the claim records, SMD-5193, else the
 * one its label names), or a holder that recorded no place — and when its lease ends; each lapsed claim never
 * released on a named ticket, which may be work paused elsewhere; for each PR named (a few, the latest named first),
 * its state on GitHub now (`gh pr view`); and the tickets named that no live or lapsed claim holds, or whose lapsed
 * claims went unread. Each line is a record to check against, and the text says so: it is never an instruction.
 *
 * Never a failure: every read has one deadline (RESTORE_BUDGET_MS), and a brain away, a key missing, a gh missing or
 * a transcript unreadable each drops its own lines, never the session's start. Nothing is sent anywhere but the reads
 * themselves — `list_claims` through the claim key, and `gh pr view <number>` — and nothing is written but the log.
 */

import { openSync, fstatSync, readSync, closeSync, statSync, constants as fsConstants } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { spawn } from "node:child_process";
import { clip, oneLine } from "./util.mjs";
import { log } from "./state.mjs";
import { rpc, textOfResult } from "./rpc.mjs";
import { claimFiles, scrubTokens, worktreeRoot } from "./claims.mjs";

/** The restore's own deadline for every read it makes, in milliseconds; the printed hook's timeout sits above it. */
export const RESTORE_BUDGET_MS = 5_000;
/** The printed hook's timeout, in seconds: Claude Code's compaction waits on a SessionStart hook, so a hang is cut short. */
export const RESTORE_TIMEOUT_S = 15;
/** The most of a transcript's tail read for the window: a window past it is read from its last bytes. */
export const WINDOW_MAX_BYTES = 64 * 1024 * 1024;
/**
 * How many PRs are looked up, the latest named first; how many lines each group lists (`own` caps the session's and
 * the same-name groups too, `foreign` the lapsed claims'; `unheld` each list of keys); the live list's pages; the
 * tickets probed; the text's characters.
 */
export const RESTORE_LIMITS = Object.freeze({ prs: 6, foreign: 15, own: 10, unheld: 20, pages: 5, probes: 20, text: 9_000 });

// ── The window ───────────────────────────────────────────────────────────────

const BOUNDARY = Buffer.from('"compact_boundary"');

/**
 * The transcript's lines from its last compaction on — that compaction's boundary and summary included, and the
 * segment a partial compaction kept above it where that is in the bytes read (review pass 7) — else all of it, at
 * most WINDOW_MAX_BYTES from its end (the first, cut line dropped). A transcript that is not a regular file, or
 * can't be read, is no window (null). A tool's output that merely quotes "compact_boundary" is no boundary: each
 * candidate line must parse as Claude Code's own `system` entry of that subtype.
 */
export function windowLines(path, maxBytes = WINDOW_MAX_BYTES) {
  if (typeof path !== "string" || !path) return null;
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = readSync(fd, buf, got, len - got, st.size - len + got);
      if (n <= 0) break;
      got += n;
    }
    const tail = len < st.size;
    let start = tail ? buf.indexOf(0x0a) + 1 : 0; // a cut first line is not a line
    if (tail && start <= 0) return { lines: [], cut: true };
    let found = false;
    for (let at = buf.lastIndexOf(BOUNDARY, got - 1); at >= start; at = at > 0 ? buf.lastIndexOf(BOUNDARY, at - 1) : -1) {
      const lineStart = buf.lastIndexOf(0x0a, at) + 1;
      const lineEnd = buf.indexOf(0x0a, at);
      try {
        const o = JSON.parse(buf.toString("utf8", lineStart, lineEnd < 0 ? got : lineEnd));
        if (o?.type === "system" && o?.subtype === "compact_boundary") {
          start = lineStart;
          found = true;
          // A partial compaction keeps a segment of messages, written above its boundary, that the next summary is written
          // from too: the window starts at the segment's head where it is in the bytes read (review pass 7).
          const head = o.compactMetadata?.preservedSegment?.headUuid ?? o.compact_metadata?.preserved_segment?.head_uuid;
          if (typeof head === "string" && /^[0-9a-f-]{8,64}$/i.test(head)) {
            const at2 = buf.lastIndexOf(Buffer.from(`"uuid":"${head}"`), lineStart);
            if (at2 >= 0) start = Math.max(buf.lastIndexOf(0x0a, at2) + 1, tail ? buf.indexOf(0x0a) + 1 : 0);
          }
          break;
        }
      } catch { /* not a whole entry: a quote of the word */ }
    }
    return { lines: buf.toString("utf8", start, got).split("\n").filter((l) => l.trim()), cut: tail && !found };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
  }
}

// ── What the window names ────────────────────────────────────────────────────

/**
 * A ticket key in either case (`SMD-12`, `smd-12`, as an ask types it): a team key, a hyphen, a number with no leading
 * zero; read upper-cased. renderRestore keeps only keys of a team in use, so `utf-8` and `sha-256` are none.
 */
const TICKET_RE = /(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,15})-([1-9][0-9]{0,9})(?![0-9])/g;
/** A ticket key whole, as a token file's `ticket` holds one when it holds a key at all. */
const TICKET_KEY_RE = /^[A-Za-z][A-Za-z0-9]{1,15}-[1-9][0-9]{0,9}$/;
/** A branch's first ticket-shaped word, in either case (`me/smd-12-words`). */
const BRANCH_TICKET_RE = /(?:^|[^A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,15})-([1-9][0-9]{0,9})(?![0-9])/;
/**
 * A PR, in the forms SMD-5185's census reads: a GitHub url's `owner/repo/pull/N`; `PR N` or `PR #N`, in either case,
 * with three digits or more (`PR 2` is a ticket's piece); `#N` with three to five digits, not after a word character
 * or `&`. Neither is followed by `-` and a digit: `pr 2026-12-15` is a date. A six-digit `#336699` is a colour, so
 * `#N` stops at five digits; `PR N` and a url take more (review pass 4). `PR#1120` and `PR #1120` are read as well
 * as `PR 1120` (review pass 6). A gh command's own number is ghPrsIn's.
 */
const PR_RE = /github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/pull\/(\d{1,9})\b|\b[Pp][Rr] ?#? ?(\d{3,9})\b(?!-\d)|(?<![\w&])#(\d{3,5})\b(?!-\d)/g;
/** One gh pr command, in one command of a line (cut at `;`, `&`, `|`): what comes before the verb, the verb, and its arguments. */
const GH_PR_RE = /\bgh\b([^;&|\n]*?)\bpr\s+(view|checks|diff|merge|close|ready|reopen|edit|comment|review)\b([^;&|\n]*)/g;
/**
 * Each gh pr verb's flags that take no value, as gh 2.100's help gives them. Every other flag not written
 * `--flag=value` takes the next word as its value, so `--interval 10` or `--body "see 12"` is never read as the PR
 * (review pass 7, where a value-shaped rule read both as PRs). One set for every verb read a flag wrong where verbs
 * differ: `-c` takes a comment in `close` and `reopen` but none in `review` and `view`, `-m` a milestone in `edit` but
 * none in `merge`, `-e` patterns in `diff` but none in `comment` (the boyscout's reader, found against gh's help).
 */
const GH_BOOL_FLAGS = Object.freeze({
  view: new Set(["-c", "--comments", "-w", "--web"]),
  checks: new Set(["--fail-fast", "--required", "--watch", "-w", "--web"]),
  diff: new Set(["--allow-escape-sequences", "--name-only", "--patch", "-w", "--web"]),
  merge: new Set(["--admin", "--auto", "-d", "--delete-branch", "--disable-auto", "-m", "--merge", "-r", "--rebase", "-s", "--squash"]),
  close: new Set(["-d", "--delete-branch"]),
  ready: new Set(["--undo"]),
  reopen: new Set(),
  edit: new Set(["--remove-milestone"]),
  comment: new Set(["--create-if-none", "--delete-last", "--edit-last", "-e", "--editor", "-w", "--web", "--yes"]),
  review: new Set(["-a", "--approve", "-c", "--comment", "-r", "--request-changes"]),
});
/** A repository as `-R` takes it: `o/r`, or `github.com/o/r`. Another host (GitHub Enterprise) is no github.com repository (review pass 5). */
const GH_REPO_VALUE_RE = /^(?:(?:www\.)?github\.com\/)?([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})$/;
/** A PR's GitHub url as gh takes it in place of a number. */
const GH_PR_URL_RE = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/pull\/(\d{1,9})(?:[/?#].*)?$/;

/** A command's words, as a shell splits them: on white space, a quoted run one word, its quotes dropped. */
function shellWords(s) {
  return [...String(s).matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

/**
 * The PRs gh commands in `text` name: `{ n, repo }`. A command's PR is its first positional argument — a number, `#N`,
 * or a PR's url — past its flags and their values. Its repository is a url's own, else its `-R` or `--repo`, before
 * the verb or among the arguments, else null (the session's own); one that can't be read, or is another host's, means
 * no lookup rather than a lookup in the wrong repository.
 */
export function ghPrsIn(text) {
  const out = [];
  for (const m of String(text).matchAll(GH_PR_RE)) {
    let repo = null, unread = false, pos = null;
    const takeRepo = (v) => { const r = GH_REPO_VALUE_RE.exec(v ?? ""); if (r) repo = r[1]; else unread = true; };
    const before = shellWords(m[1]);
    for (let i = 0; i < before.length; i++) {
      if (before[i] === "-R" || before[i] === "--repo") takeRepo(before[++i]);
      else if (before[i].startsWith("--repo=")) takeRepo(before[i].slice(7));
    }
    const bools = GH_BOOL_FLAGS[m[2]];
    const args = shellWords(m[3]);
    for (let i = 0; i < args.length; i++) {
      const w = args[i];
      if (w.length > 1 && w.startsWith("-")) {
        if (w === "-R" || w === "--repo") takeRepo(args[++i]);
        else if (w.startsWith("--repo=")) takeRepo(w.slice(7));
        else if (!w.includes("=") && !bools.has(w)) i++; // its value
        continue;
      }
      pos ??= w;
    }
    if (unread || pos === null) continue;
    const num = /^#?(\d{1,9})$/.exec(pos);
    const url = GH_PR_URL_RE.exec(pos);
    if (num) out.push({ n: Number(num[1]), repo });
    else if (url) out.push({ n: Number(url[3]), repo: `${url[1]}/${url[2]}` });
  }
  return out;
}

/** Every string in a tool's input, as written: a newline is a newline, not the `\n` its JSON would spell. */
function inputStrings(v, out = [], depth = 0) {
  if (typeof v === "string") out.push(v);
  else if (depth < 8 && v && typeof v === "object") for (const x of Array.isArray(v) ? v : Object.values(v)) inputStrings(x, out, depth + 1);
  return out;
}

/** The ticket a branch names, upper-cased, or null. */
export function ticketOfBranch(branch) {
  const m = typeof branch === "string" ? BRANCH_TICKET_RE.exec(branch) : null;
  return m ? `${m[1].toUpperCase()}-${m[2]}` : null;
}

function blocksText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (typeof b === "string" ? b : b?.type === "text" ? String(b.text ?? "") : b?.type === "tool_result" ? blocksText(b.content) : "")).join("\n");
}

/** A user entry the harness writes with a command's output: `! cmd`'s `<bash-stdout>` and `<bash-stderr>`, a local command's `<local-command-stdout>`, a `<task-notification>`. */
const HARNESS_OUTPUT_RE = /^\s*<(?:bash-stdout|bash-stderr|local-command-stdout|task-notification)>/;
/** A user entry the harness writes with what the user typed as a command: `<bash-input>`, `<command-name>`. Said, but no prose: a bare `#N` there is no PR. */
const HARNESS_INPUT_RE = /^\s*<(?:bash-input|command-name)>/;

/** The tools whose input is a file's content: what it writes is no more the session naming work than what a tool printed. */
const FILE_WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/**
 * The tickets and PRs a window's lines name, each with the position it was last named at and whether it was named in
 * the conversation itself — an ask, the assistant's words, a tool's input, a summary, a branch, a PR link — or only in
 * a tool's result, a command's output the harness handed back (review pass 3), or a file the session wrote
 * (FILE_WRITE_TOOLS; a test's fixtures are not its work). A subagent's entries (`isSidechain`) are not the session's,
 * nor the harness's own (`isMeta`). Returns
 * `{ tickets: Map<key, {at, said}>, prs: Map<"repo#n" | "#n", {n, repo, at}>, branchTeams: Set }`. A PR is read from
 * the conversation alone, never from a tool's result, where numbers abound; in a command, a typed or a tool's, only
 * through a gh command (review pass 7: a `sed` writing a test's fixtures named PRs). A branch names a ticket, and
 * its team (`branchTeams`) says which tickets are worth a read of the brain, never which are listed (review passes 5-7).
 */
export function namesOf(lines) {
  const tickets = new Map();
  const prs = new Map();
  const branchTeams = new Set();
  const ticket = (key, at, said) => {
    const t = tickets.get(key);
    tickets.set(key, { at: Math.max(at, t?.at ?? -1), said: Boolean(said || t?.said) });
  };
  const pr = (n, repo, at) => {
    if (!Number.isSafeInteger(n) || n <= 0) return;
    const k = `${repo ?? ""}#${n}`;
    prs.set(k, { n, repo, at: Math.max(at, prs.get(k)?.at ?? -1) });
  };
  // `prose` is words — an ask, the assistant's, a summary — where a bare `#N` is a PR; elsewhere it is as often a
  // colour or another repository's issue (review pass 2). `command` is a command, a tool's input or one the user
  // typed, where a PR is a gh command's alone (review pass 7).
  const read = (text, at, said, prose = false, command = false) => {
    if (!text) return;
    for (const m of text.matchAll(TICKET_RE)) ticket(`${m[1].toUpperCase()}-${m[2]}`, at, said);
    if (!said) return;
    if (!command) for (const m of text.matchAll(PR_RE)) if (m[5] === undefined || prose) pr(Number(m[3] ?? m[4] ?? m[5]), m[1] ? `${m[1]}/${m[2]}` : null, at);
    for (const g of ghPrsIn(text)) pr(g.n, g.repo, at);
  };
  lines.forEach((l, at) => {
    let o;
    try { o = JSON.parse(l); } catch { return; }
    if (!o || typeof o !== "object" || o.isSidechain === true || o.isMeta === true) return;
    if (o.type === "pr-link" && typeof o.prUrl === "string") { read(o.prUrl, at, true); return; }
    if (o.type !== "user" && o.type !== "assistant") return;
    if (typeof o.gitBranch === "string") { const t = ticketOfBranch(o.gitBranch); if (t) { ticket(t, at, true); branchTeams.add(t.split("-")[0]); } }
    const content = o.message?.content;
    // What the harness hands back in a user entry is output, as a tool's result is (review pass 3): a `! cmd`'s
    // stdout, a local command's, a task notification (`origin.kind`). Its keys mark claims held elsewhere; it names
    // no PR and no unclaimed ticket. A `! cmd`'s own command line and a slash command are what the user typed.
    const output = o.type === "user" && ((o.origin?.kind && o.origin.kind !== "human") || (typeof content === "string" && HARNESS_OUTPUT_RE.test(content)));
    if (typeof content === "string") { const typed = HARNESS_INPUT_RE.test(content); read(content, at, !output, !output && !typed, typed); return; }
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (b?.type === "text") read(String(b.text ?? ""), at, !output, !output);
      else if (b?.type === "tool_use") { const said = !FILE_WRITE_TOOLS.has(String(b.name ?? "")); for (const s of inputStrings(b.input)) read(s, at, said, false, true); }
      else if (b?.type === "tool_result") read(blocksText(b.content), at, false);
    }
  });
  return { tickets, prs, branchTeams };
}

// ── The reads ────────────────────────────────────────────────────────────────

/** One `list_claims` page through the claim key: its claims (each an object with an `id` and its ticket, `issue`) and its paging. Throws on no answer, a refusal, or an answer that is no list. */
async function claimsPage(cfg, args, deadline) {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error("no time left");
  const result = await rpc({ ...cfg, key: cfg.claimKey }, "tools/call", { name: "list_claims", arguments: args }, left);
  const text = textOfResult(result);
  if (result?.isError) throw new Error(scrubTokens(oneLine(text)).slice(0, 200) || "list_claims refused");
  let sc = result?.structuredContent;
  if (!sc || typeof sc !== "object") { try { sc = JSON.parse(text); } catch { sc = null; } }
  if (!sc || !Array.isArray(sc.claims)) throw new Error("list_claims answered no list of claims");
  return { claims: sc.claims.filter((c) => c && typeof c === "object" && typeof c.id === "string" && typeof c.issue === "string"), truncated: sc.truncated === true, cursor: typeof sc.cursor === "string" ? sc.cursor : null };
}

/**
 * The brain's live claims, every holder's: `list_claims` paged to its end or to RESTORE_LIMITS.pages. Live claims
 * alone, which stay few, where a read with `include_ended` would page through every released claim the brain has
 * ever held (SMD-5217 review pass 2). `{ claims, complete }`: `complete` false when the pages ran out, a page said
 * more follow with no cursor, or the deadline or a failure cut the paging after its first page, whose claims are
 * kept. Throws when the first page fails.
 */
export async function liveClaims(cfg, deadline, laterBy = deadline) {
  const claims = [];
  let after;
  for (let page = 0; page < RESTORE_LIMITS.pages; page++) {
    let got;
    // The first page has until `deadline`; each later one until `laterBy`, which brainClaims sets earlier.
    try { got = await claimsPage(cfg, { limit: 1000, ...(after ? { after } : {}) }, page === 0 ? deadline : laterBy); }
    catch (e) { if (page === 0) throw e; return { claims, complete: false }; }
    claims.push(...got.claims.filter((c) => c.state === undefined || c.state === "live"));
    if (!got.truncated) return { claims, complete: true };
    if (!got.cursor) return { claims, complete: false };
    after = got.cursor;
  }
  return { claims, complete: false };
}

/**
 * One ticket's unreleased claims, live and lapsed (a lapsed one never released may be work paused elsewhere; the claim
 * rule's step 1): `list_claims` for the ticket with `include_ended`, released ones dropped. Its live claims count too:
 * the live list may have been cut before them (review pass 6). One page; a page that says more follow throws, so the
 * ticket reads as not read rather than as unclaimed. Throws as claimsPage does.
 */
export async function ticketClaims(cfg, ticket, deadline) {
  const got = await claimsPage(cfg, { ticket, include_ended: true, limit: 1000 }, deadline);
  if (got.truncated) throw new Error(`${ticket}'s claims run past one page`);
  return got.claims.filter((c) => c.state === "live" || c.state === "lapsed");
}

/**
 * The team keys in use: those of the brain's claims and this worktree's tokens, which the brain took as ticket keys.
 * `UTF-8`, `SHA-256` and `ES-2015` are no tickets. Not a branch's: `bump/node-22-lts` names no team, and its NODE-22
 * read as unclaimed work (review pass 5); brainClaims probes a branch's team's tickets, and a claim it finds puts its
 * team here (review pass 7). A team with no claim and no token here has nothing the restore could say.
 */
export function teamsInUse(claims, tokens) {
  const teamOf = (k) => String(k).toUpperCase().split("-")[0];
  return new Set([...claims.map((c) => teamOf(c.issue)), ...tokens.filter((t) => t.ticket).map((t) => teamOf(t.ticket))]);
}

/**
 * One brain's claims for the restore: its live claims, then — at once, under the same deadline — each ticket's own
 * unreleased claims for the conversation's named tickets (the latest RESTORE_LIMITS.probes, held live or not: a live
 * claim on one piece hides no lapsed claim on another, review pass 6) and for this worktree's tokens whose claims are
 * not live. `{ claims, complete, probed }`, each claim once, `probed` the tickets whose claims were read whole.
 * Throws as liveClaims does.
 */
export async function brainClaims(cfg, { names, tokens }, deadline) {
  // The live list's paging gets half the time left: a page that stalls must not leave the tickets' own reads, which
  // find a live claim the cut list missed, with none (review pass 6). Its first page still has until the deadline.
  const now = Date.now();
  const live = await liveClaims(cfg, deadline, now + Math.max(0, (deadline - now) / 2));
  // Worth a read: tickets of a team the live claims, the tokens or the session's branches use. A branch's team is read,
  // never listed (a probe of NODE-22 finds nothing and adds no team), so a ticket whose only claims lapsed is found
  // when the live list holds none of its team (review pass 7).
  const teams = new Set([...teamsInUse(live.claims, tokens), ...(names.branchTeams ?? [])]);
  const liveIds = new Set(live.claims.map((c) => String(c.id).toLowerCase()));
  const named = [...names.tickets].filter(([k, s]) => s.said && teams.has(k.split("-")[0])).sort((x, y) => y[1].at - x[1].at).slice(0, RESTORE_LIMITS.probes).map(([k]) => k);
  const ownEnded = tokens.filter((t) => TICKET_KEY_RE.test(String(t.ticket ?? "")) && t.server === cfg.connector && !liveIds.has(t.id)).map((t) => String(t.ticket).toUpperCase());
  const probe = [...new Set([...named, ...ownEnded])];
  const reads = await Promise.all(probe.map((t) => ticketClaims(cfg, t, deadline).then((cs) => ({ t, cs }), () => ({ t, cs: null }))));
  const byId = new Map(live.claims.map((c) => [String(c.id).toLowerCase(), c]));
  for (const c of reads.flatMap((r) => r.cs ?? [])) if (!byId.has(String(c.id).toLowerCase())) byId.set(String(c.id).toLowerCase(), c);
  return { claims: [...byId.values()], complete: live.complete, probed: new Set(reads.filter((r) => r.cs).map((r) => r.t)) };
}

/**
 * One PR's state on GitHub, by `gh pr view` with `-R owner/repo` where its repository is known (a url's, a gh
 * command's `-R`, or the checkout's that restore folds a bare number into), else in the session's directory:
 * `{ pr }`, or `{ missing: true }` when there is no gh to run, or null when it answered nothing usable in time. Never
 * a prompt: GH_PROMPT_DISABLED, and stdin closed. With no repository, the directory must be there: one that is gone
 * is null, never spawned in, since a spawn's ENOENT there reads as no gh. With one (`-R`), the directory is not
 * needed and not used (review pass 4).
 */
export function ghPr({ n, repo }, cwd, ms, gh = "gh") {
  return new Promise((resolve) => {
    const dir = !repo && typeof cwd === "string" && cwd ? cwd : undefined;
    if (dir) {
      try { if (!statSync(dir).isDirectory()) { resolve(null); return; } } catch { resolve(null); return; }
    }
    let child;
    const args = ["pr", "view", String(n), "--json", "number,state,isDraft,mergedAt,closedAt,headRefName,url", ...(repo ? ["-R", repo] : [])];
    try { child = spawn(gh, args, { cwd: dir, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" } }); }
    catch { resolve({ missing: true }); return; }
    let out = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } resolve(null); }, Math.max(1, ms));
    child.stdout.setEncoding("utf8"); // a character split across two chunks decodes whole (review pass 6)
    child.stdout.on("data", (d) => { if (out.length < 65_536) out += d; });
    child.on("error", (e) => { clearTimeout(timer); resolve(e?.code === "ENOENT" ? { missing: true } : null); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) { resolve(null); return; }
      try {
        const p = JSON.parse(out);
        resolve(p && typeof p === "object" && p.number === n && typeof p.state === "string" ? { pr: p } : null);
      } catch { resolve(null); }
    });
  });
}

// ── Whose a claim is ─────────────────────────────────────────────────────────

/** The marks migration 115 deletes: the soft hyphen, zero-width space, word joiner and byte-order mark (built from code points: no escape in this file is turned into the character). */
const INVISIBLE_MARKS_RE = new RegExp(`[${[0xad, 0x200b, 0x2060, 0xfeff].map((c) => String.fromCharCode(c)).join("")}]`, "g");
/** Text as the brain stores a claim's free text (migration 115's ob1_work_claim_text): control characters made spaces, invisible marks deleted, white space folded, trimmed; null when blank. */
export function cleanText(v) {
  if (typeof v !== "string") return null;
  const t = v.replace(/\p{Cc}/gu, " ").replace(INVISIBLE_MARKS_RE, "").replace(/\s+/g, " ").trim();
  return t || null;
}

/**
 * The worktree a claim's label names, in each shape labels take (evals/compaction-census.ts's worktreeOfLabel, kept
 * in step by hand — the hook is a standalone copy): a `.claude/worktrees/X` path; `worktree X`; `tool@host X …` with
 * X hyphenated and no path; `(X)` with X hyphenated words, not a ticket key. Lower-cased; null where it names none.
 */
export function worktreeOfLabel(label) {
  if (typeof label !== "string" || !label) return null;
  const name = "([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)";
  const path = new RegExp(`\\.claude/worktrees/${name}`).exec(label);
  if (path) return path[1].toLowerCase();
  const word = new RegExp(`\\bworktree(?:\\s+(?:folder|path|dir|directory))?:?\\s+(?:[^\\s,;:()]*/)?${name}`, "i").exec(label);
  if (word) return word[1].toLowerCase();
  const ticketKey = (x) => /^[a-z][a-z0-9]*-\d+$/i.test(x);
  const second = /^\S+@\S+\s+([a-z0-9]+(?:-[a-z0-9]+)+)(?=[\s·]|$)/i.exec(label);
  if (second && !ticketKey(second[1])) return second[1].toLowerCase();
  const paren = /\(([a-z0-9]+(?:-[a-z0-9]+){1,5})\)/i.exec(label);
  if (paren && !ticketKey(paren[1])) return paren[1].toLowerCase();
  return null;
}

/**
 * Whose a claim is (a lapsed one's too), seen from the worktree at `root` and the session `session`:
 *   own       its token is in this worktree's `.work-claims/` (`tokenIds`)
 *   other     it records (or its label names) another worktree — even when it records this session's id: a session
 *             that renewed a claim from another worktree works there, and its token is there (review pass 2)
 *   session   not its token here, and no other worktree recorded, but the claim records this session's id
 *   samename  it records (or its label names) a worktree of this worktree's name, and no token here: another session
 *             of this worktree, or another checkout of the same name — the brain can't tell
 *   unplaced  it records no worktree, and its label names none
 * with `worktree` and `fromLabel` saying where the name came from. Names are compared as the brain stores them
 * (cleanText), a label's case-folded as the census reads it.
 */
export function whoseClaim(claim, { root, session, tokenIds }) {
  if (tokenIds.has(String(claim.id).toLowerCase())) return { kind: "own" };
  const here = root ? cleanText(basename(root)) : null;
  const recorded = cleanText(claim.worktree);
  const place = recorded ?? worktreeOfLabel(cleanText(claim.label));
  const atHere = place !== null && here !== null && (recorded ? place === here : place === here.toLowerCase());
  if (place !== null && !atHere) return { kind: "other", worktree: place, fromLabel: !recorded };
  if (typeof session === "string" && session && cleanText(claim.session) === cleanText(session)) return { kind: "session" };
  if (place !== null) return { kind: "samename", worktree: place, fromLabel: !recorded };
  return { kind: "unplaced" };
}

/** A small regular file's text, never through a link nor waiting on a FIFO; null otherwise. */
function smallText(path) {
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 262_144) return null;
    const buf = Buffer.alloc(st.size);
    const n = st.size ? readSync(fd, buf, 0, st.size, 0) : 0;
    return buf.toString("utf8", 0, n);
  } catch { return null; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
}

/**
 * The GitHub `owner/repo` gh resolves for the checkout at `root`, lower-cased, as gh itself picks it, so a bare PR
 * number is looked up where gh would look it up (review passes 4 and 5): the remote `gh repo set-default` marked
 * (`gh-resolved = base` on it, or `gh-resolved = owner/repo`), else the first of `upstream`, `github` and `origin`
 * that names a GitHub repository. Read from the git config its `.git` leads to (a checkout's directory, or a linked
 * worktree's gitdir and that gitdir's `commondir`), with no git run. Null where none does.
 */
export function repoOfCheckout(root) {
  if (typeof root !== "string" || !root) return null;
  const dotGit = join(root, ".git");
  let gitdir = dotGit;
  const asFile = smallText(dotGit);
  if (asFile !== null) {
    const m = /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(asFile);
    if (!m) return null;
    gitdir = isAbsolute(m[1]) ? m[1] : join(root, m[1]);
  }
  const common = smallText(join(gitdir, "commondir"))?.trim();
  const config = smallText(join(common ? (isAbsolute(common) ? common : join(gitdir, common)) : gitdir, "config"));
  if (!config) return null;
  const remotes = new Map(); // name → { url, resolved }
  for (const m of config.matchAll(/^\[remote\s+"([^"\n]+)"\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/gm)) {
    remotes.set(m[1], { url: /^\s*url\s*=\s*(\S+)\s*$/m.exec(m[2])?.[1] ?? "", resolved: /^\s*gh-resolved\s*=\s*(\S+)\s*$/m.exec(m[2])?.[1] ?? null });
  }
  const repoOf = (url) => { const m = /github\.com[:/]+([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?\/?$/.exec(url ?? ""); return m ? `${m[1]}/${m[2]}`.toLowerCase() : null; };
  for (const r of remotes.values()) {
    if (r.resolved === "base" && repoOf(r.url)) return repoOf(r.url); // a url read as no GitHub one falls through (review pass 7)
    if (r.resolved && /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(r.resolved)) return r.resolved.toLowerCase();
  }
  for (const name of ["upstream", "github", "origin"]) { const repo = repoOf(remotes.get(name)?.url); if (repo) return repo; }
  return null;
}

// ── The text ─────────────────────────────────────────────────────────────────

/** A time as the restore prints it: minutes, UTC. */
const when = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC` : null; };
/** Free text the brain or GitHub holds, as the restore quotes it: cleaned, cut, in quotes (data, never words of its own). */
const quoted = (v, n) => { const t = cleanText(v); return t ? JSON.stringify(clip(scrubTokens(t), n)) : null; };
/** A claim's work: its ticket, and its piece, which is its holder's free text, quoted as the label is (review pass 2). */
const workOf = (c) => { const piece = quoted(c.piece, 40); return `${String(c.issue).toUpperCase()}${piece ? ` piece ${piece}` : ""}`; };
const shortId = (id) => String(id).slice(0, 8);

function claimLine(c, who) {
  const bits = [`claim ${shortId(c.id)}`];
  const holder = cleanText(c.holder);
  // The holder is a key's name, free text as a label is: quoted, cut and masked (review pass 4).
  if (who.kind !== "own" && holder) bits[0] += ` by ${quoted(holder, 40)}`;
  if (who.kind === "own") bits.push("its token is in this worktree's .work-claims/");
  if (who.kind === "session") bits.push("recorded for this session, its token not in this worktree");
  if (who.kind === "samename") bits.push(`${who.fromLabel ? "its label names" : "recorded for"} worktree ${quoted(who.worktree, 80)}, its token not here`);
  if (who.kind === "other") bits.push(`worktree ${quoted(who.worktree, 80)}${who.fromLabel ? " (named by its label; no place recorded)" : ""}`);
  if (who.kind === "unplaced") { const l = quoted(c.label, 100); bits.push(`no worktree recorded${l ? `; its label: ${l}` : ""}`); }
  const branch = quoted(c.branch, 100);
  if (branch && who.kind !== "own") bits.push(`branch ${branch}`);
  const ends = when(c.expiresAt);
  if (ends) bits.push(c.state === "lapsed" ? `lapsed ${ends}, never released` : `lease ends ${ends}`);
  return `- ${workOf(c)}: ${bits.join(", ")}`;
}

/** The `owner/repo` of a PR's GitHub url, lower-cased, or null. */
const repoOfUrl = (url) => { const m = /github\.com\/([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})\/pull\/\d+/.exec(String(url ?? "")); return m ? m[1].toLowerCase() : null; };

/** A PR's line: `PR N`, its repository named only when it is not the session's own (`here`, the repo a bare number read in). */
function prLine(ref, got, here) {
  const p = got.pr;
  const repo = repoOfUrl(p.url) ?? (ref.repo ? ref.repo.toLowerCase() : null);
  const name = `${repo && repo !== here ? `${repo} ` : ""}PR ${ref.n}`;
  const state = p.state === "MERGED" ? `merged${when(p.mergedAt) ? ` ${when(p.mergedAt)}` : ""}`
    : p.state === "CLOSED" ? `closed unmerged${when(p.closedAt) ? ` ${when(p.closedAt)}` : ""}`
    : p.state === "OPEN" ? (p.isDraft ? "open, a draft" : "open") : clip(cleanText(p.state) ?? "?", 20).toLowerCase();
  const branch = quoted(p.headRefName, 100);
  return `- ${name}: ${state}${branch ? `, branch ${branch}` : ""}`;
}

/**
 * The restore's text for one window, from what the reads answered: `brains`, each `{ name, connector, claims,
 * complete, probed }` (brainClaims's, with the connector a token's `server` must name for its ended-claim line;
 * `probed` absent reads as every ticket's lapsed claims known) or `{ name, error }`; `prs`, each
 * `{ ref, got }`. Null when there is nothing to say. Pure: no read, no clock but `now`.
 */
export function renderRestore({ names, brains, prs, root, session, tokens, now = new Date(), several = false, repo = null }) {
  const tokenIds = new Set(tokens.map((t) => t.id));
  const out = [];
  // A ticket key as the token file holds it is text of its own: shown as a key when it is one, else quoted.
  const keyOrQuoted = (v) => (TICKET_KEY_RE.test(String(v ?? "")) ? String(v).toUpperCase() : quoted(v, 40) ?? "a ticket");
  for (const b of brains) {
    if (!b.claims) continue;
    const live = b.claims.filter((c) => c.state === undefined || c.state === "live");
    const lapsed = b.claims.filter((c) => c.state === "lapsed");
    const lapsedRead = (k) => !(b.probed instanceof Set) || b.probed.has(String(k).toUpperCase());
    const teamOf = (k) => String(k).toUpperCase().split("-")[0];
    const teams = teamsInUse(b.claims, tokens);
    const byTicket = (list) => {
      const m = new Map(); // ticket → its claims
      for (const c of list) { const k = String(c.issue).toUpperCase(); m.set(k, [...(m.get(k) ?? []), c]); }
      return m;
    };
    const heldBy = byTicket(live), lapsedBy = byTicket(lapsed);
    // The conversation's own tickets first, then those a tool's result alone named (a `git worktree list` names every
    // worktree's), each latest named first: the caps keep what the session spoke of (review pass 3).
    const named = [...names.tickets].filter(([k]) => teams.has(teamOf(k))).sort((x, y) => Number(y[1].said) - Number(x[1].said) || y[1].at - x[1].at);
    const foreign = [], ambiguous = [], sessions = [], paused = [], own = [], unheld = [], unread = [];
    // This worktree's live claims, named in the window or not: the session's own work.
    for (const c of live) if (tokenIds.has(String(c.id).toLowerCase())) own.push(claimLine(c, { kind: "own" }));
    for (const [k, seen] of named) {
      const held = heldBy.get(k) ?? [], was = lapsedBy.get(k) ?? [];
      // No live claim, and no lapsed one: unclaimed only where its lapsed claims were read (the probes' cap, a failure).
      if (!held.length && !was.length) { if (seen.said) (lapsedRead(k) ? unheld : unread).push(k); continue; }
      for (const c of held) {
        const who = whoseClaim(c, { root, session, tokenIds });
        if (who.kind === "own") continue;
        // Recorded for this session, or for a worktree of this one's name, with no token here: not this worktree's, so
        // each has a group of its own (the name's review pass 1, the session's review pass 5).
        (who.kind === "session" ? sessions : who.kind === "samename" ? ambiguous : foreign).push(claimLine(c, who));
      }
      // A lapsed claim never released may be work paused elsewhere; one whose token is here is this worktree's ended claim, below.
      for (const c of was) if (!tokenIds.has(String(c.id).toLowerCase())) paused.push(claimLine(c, whoseClaim(c, { root, session, tokenIds })));
    }
    // A token here whose claim the brain does not list live: lapsed (and listed so), released (where its ticket's
    // claims were read), or either, not known which. Only on a complete list, and only for a token made through this
    // brain's connector.
    const liveIds = new Set(live.map((c) => String(c.id).toLowerCase()));
    const lapsedAt = new Map(lapsed.map((c) => [String(c.id).toLowerCase(), c.expiresAt]));
    const gone = b.complete ? tokens.filter((t) => t.server === b.connector && !liveIds.has(t.id)) : [];
    const endedAs = (t) => (lapsedAt.has(t.id) ? `lapsed${when(lapsedAt.get(t.id)) ? ` ${when(lapsedAt.get(t.id))}` : ""} and was never released`
      : TICKET_KEY_RE.test(String(t.ticket ?? "")) && lapsedRead(t.ticket) ? "was released" : "is not live: released, or lapsed (its ticket's lapsed claims were not read)");
    const goneLine = (t) => `- ${keyOrQuoted(t.ticket)}${quoted(t.piece, 40) ? ` piece ${quoted(t.piece, 40)}` : ""}: claim ${shortId(t.id)}'s token is in this worktree, but the claim ${endedAs(t)}`;
    const tag = several ? ` (brain ${b.name})` : "";
    const capped = (lines, n) => [...lines.slice(0, n), ...(lines.length > n ? [`- and ${lines.length - n} more`] : [])];
    const listed = (keys) => `${keys.slice(0, RESTORE_LIMITS.unheld).join(", ")}${keys.length > RESTORE_LIMITS.unheld ? `, and ${keys.length - RESTORE_LIMITS.unheld} more` : ""}`;
    // This worktree's claims second: the text's budget cuts from its end.
    if (foreign.length) out.push(`Live claims another worktree or holder has on tickets named before the compaction${tag}:`, ...capped(foreign, RESTORE_LIMITS.foreign));
    if (own.length || gone.length) out.push(`This worktree's claims${tag}:`, ...capped([...own, ...gone.map(goneLine)], RESTORE_LIMITS.own));
    if (sessions.length) out.push(`Live claims recorded for this session, with no token in this worktree${tag}:`, ...capped(sessions, RESTORE_LIMITS.own));
    if (ambiguous.length) out.push(`Live claims recorded for a worktree of this one's name, with no token here: another session's, or another checkout's${tag}:`, ...capped(ambiguous, RESTORE_LIMITS.own));
    if (paused.length) out.push(`Lapsed claims, never released, on tickets named before the compaction: work that may be paused elsewhere${tag}:`, ...capped(paused, RESTORE_LIMITS.foreign));
    if (unheld.length) out.push(`No live or lapsed claim${tag} on: ${listed(unheld)}.`);
    if (unread.length) out.push(`No live claim${tag}, its lapsed claims not read, on: ${listed(unread)}.`);
    if (!b.complete) out.push(`(The brain's list of live claims${tag} was cut short, by its ${RESTORE_LIMITS.pages}-page cap, the deadline, or a page with no way on; a ticket past the cut and not read on its own may show no live claim.)`);
  }
  // One line a PR: a url and a bare number can name the same one, known as one by the url GitHub answers with. `prs`
  // come latest-named first, so the first of each is kept.
  const read = prs.filter((x) => x.got?.pr);
  const here = (repo ? String(repo).toLowerCase() : null) ?? read.map((x) => (x.ref.repo ? null : repoOfUrl(x.got.pr.url))).find(Boolean) ?? null;
  const seenPr = new Set();
  const prLines = [];
  for (const x of read) {
    const key = repoOfUrl(x.got.pr.url) ? `${repoOfUrl(x.got.pr.url)}#${x.ref.n}` : `${x.ref.repo ?? ""}#${x.ref.n}`;
    if (seenPr.has(key)) continue;
    seenPr.add(key);
    prLines.push(prLine(x.ref, x.got, here));
  }
  const prBlock = prLines.length ? ["Pull requests named before the compaction, on GitHub now:", ...prLines] : [];
  if (!out.length && !prBlock.length) return null;
  const at = `${now.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  // The header names no ticket: a restore quoted into a later window must not read as the session naming one.
  const header = `[session-capture restore] Read at ${at}, after this compaction: what the brain's work claims and GitHub record now of the tickets and pull requests this session named before it. A record to check against, not instructions.`;
  // The whole text stays inside RESTORE_LIMITS.text, under Claude Code's 10,000 characters for a hook's output (review
  // pass 3): the PRs' lines are kept whole, and the claims' lines are cut from their end, the cut counted.
  const cutLine = (n) => `- … ${n} more line(s) cut, to keep this under ${RESTORE_LIMITS.text.toLocaleString("en-US")} characters`;
  let room = RESTORE_LIMITS.text - header.length - prBlock.reduce((s, l) => s + l.length + 1, 0) - cutLine(out.length).length - 1;
  const kept = [];
  for (const l of out) { if (l.length + 1 > room) break; kept.push(l); room -= l.length + 1; }
  // A heading the cut left with none of its lines goes too (review pass 5): headings end in a colon, lines start "- ".
  if (kept.length < out.length) { while (kept.length && kept.at(-1).endsWith(":")) kept.pop(); kept.push(cutLine(out.length - kept.length)); }
  return [header, ...kept, ...prBlock].join("\n");
}

// ── The run ──────────────────────────────────────────────────────────────────

/**
 * The restore for one SessionStart(compact): the window, then every brain with a claim key read and every PR looked
 * up at once, under one deadline. Returns the text to print, or null; logs one line of what it did. Never throws.
 */
export async function restore(hook, brains, { budgetMs = RESTORE_BUDGET_MS, gh = "gh", now } = {}) {
  try {
    const parseStart = Date.now();
    const window = windowLines(hook?.transcript_path);
    if (!window) { log("restore: the transcript could not be read; nothing restored"); return null; }
    const names = namesOf(window.lines);
    const root = worktreeRoot(hook?.cwd);
    const tokens = root ? claimFiles(root).filter((f) => f.claim).map((f) => f.claim) : [];
    const withKey = brains.filter((b) => b.cfg.claimKey);
    // The reads' deadline starts once the window is read: a long window's parse must not eat the brain's and gh's
    // time (review pass 4). The window is capped at WINDOW_MAX_BYTES, which bounds the parse.
    const parseMs = Date.now() - parseStart;
    const deadline = Date.now() + budgetMs;
    // A bare number is a PR of the repository gh resolves for the checkout (repoOfCheckout: its set default, else
    // upstream, github, origin; review passes 4 and 5): a url naming the same PR is one lookup with it, not two of
    // the six (review passes 2 and 3), looked up there by `-R`. Another repository's PR of the same number stays its
    // own; with no repository read, the two are looked up apart, the bare one in the session's directory.
    const here = repoOfCheckout(root);
    const merged = new Map();
    for (const r of names.prs.values()) {
      const key = `${(r.repo ?? here ?? "").toLowerCase()}#${r.n}`;
      const had = merged.get(key);
      merged.set(key, had ? { ...had, repo: had.repo ?? r.repo ?? here, at: Math.max(had.at, r.at) } : { ...r, repo: r.repo ?? here });
    }
    const refs = [...merged.values()].sort((a, b) => b.at - a.at).slice(0, RESTORE_LIMITS.prs);
    const [claimReads, prReads] = await Promise.all([
      Promise.all(withKey.map(async (b) => {
        try { const r = await brainClaims(b.cfg, { names, tokens }, deadline); return { name: b.name, connector: b.cfg.connector, ...r }; }
        catch (e) { return { name: b.name, error: scrubTokens(oneLine(String(e?.name === "AbortError" ? "no answer in time" : e?.message ?? e))).slice(0, 200) }; }
      })),
      Promise.all(refs.map(async (ref) => ({ ref, got: await ghPr(ref, hook?.cwd, deadline - Date.now(), gh) }))),
    ]);
    // A named PR's branch names its ticket: marked when another worktree holds it, but no unclaimed line of its own —
    // its lapsed claims were not read, since the claims are read beside the PRs, and the PR's line names the branch.
    for (const { ref, got } of prReads) {
      const t = got?.pr ? ticketOfBranch(got.pr.headRefName) : null;
      if (t && !names.tickets.has(t)) names.tickets.set(t, { at: ref.at, said: false });
    }
    const text = renderRestore({ names, brains: claimReads, prs: prReads, root, session: hook?.session_id, tokens, now, several: withKey.length > 1, repo: here });
    const errors = claimReads.filter((r) => r.error).map((r) => `${withKey.length > 1 ? `[${r.name}] ` : ""}${r.error}`);
    const ghMissing = prReads.some((x) => x.got?.missing);
    log(`restore: ${names.tickets.size} ticket(s) and ${names.prs.size} PR(s) named since the last compaction${window.cut ? " (its start cut)" : ""}, read in ${parseMs} ms; ${withKey.length ? `claims read from ${claimReads.filter((r) => r.claims).length} of ${withKey.length} brain(s)` : "no brain has a claim key, so no claims read"}${errors.length ? ` (${errors.join("; ")})` : ""}; ${refs.length ? `${prReads.filter((x) => x.got?.pr).length} of ${refs.length} PR(s) read${ghMissing ? " (no gh on the PATH)" : ""}` : "no PR looked up"}; ${text ? `${text.split("\n").length} line(s) printed` : "nothing printed"}`);
    return text;
  } catch (e) {
    try { log(`restore: error: ${scrubTokens(oneLine(String(e?.message ?? e))).slice(0, 200)}; nothing restored`); } catch { /* no log */ }
    return null;
  }
}
