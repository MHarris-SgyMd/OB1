/**
 * lib/claims.mjs — the session hook's work-claim renewal (SMD-3602; moved here
 * by SMD-4338): the token files a worktree keeps, a renewal through the
 * brain's claim key, the markers left beside a token file, the check before a
 * lapsed claim is revived, the claims hook's look at the agent's own claim
 * calls, the `work` stamp at a prompt (SMD-4596), and --check's lines for a
 * claim key.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, unlinkSync, renameSync, openSync, closeSync, statSync, lstatSync, fstatSync, fchmodSync, realpathSync, constants as fsConstants } from "node:fs";
import { join, basename, isAbsolute, dirname } from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { UUID, oneLine, shownUrl } from "./util.mjs";
import { CONFIG_PATH, LOG_PATH, SELF, STATE_DIR, ensureDirs, log, useStateRoot } from "./state.mjs";
import { SDK_ERROR_RE, resultText, rpc, textOfResult } from "./rpc.mjs";
import { CONNECTOR_RE } from "./config.mjs";

// ── Work claims (SMD-3602) ───────────────────────────────────────────────────
//
// An agent claims its ticket on the brain before it makes the branch
// (claim_work, SMD-3598) and keeps the token in `.work-claims/<claim id>.json`
// at its worktree's root, git-ignored, mode 600. The hook renews each claim
// whose token the session's worktree holds, through the config's `claim_key`
// — the very key the agent claims with: at a compaction and a session's end,
// and, with the `--claims` hook pasted, at most hourly while tools run and
// prompts arrive. It never claims (a branch for a ticket and a scratch branch
// look alike) and never releases (a session can end with its PR open): a claim
// ends at its release, or lapses when nothing renews it. The agent renews too;
// the hook is the backstop. What the agent must hear, it leaves beside the token
// file: `<id>.ended.json` when the claim ended, `<id>.blocked.json` when another
// claim covered its work, at a renewal of the hook's or the agent's own (read
// from the claims hook's PostToolUse and PostToolUseFailure), or while it
// lapsed — checked before the hook revives a claim it knows lapsed (lapseCheck).
//
// A claim also says whose move it is, by a stamp (set_claim_waiting, SMD-4596,
// migration 158). With the `--claims` hook pasted, a prompt stamps `work` on
// the worktree's one claim the hook's record shows live: a prompt means work
// has resumed. A worktree with several such claims (a stack of pull requests)
// is stamped by its agent alone: a prompt does not say which claim it is about.
// The agent stamps `maintainer` itself when it hands back, and the hook stamps
// nothing at a turn's end. A stamp is not a renewal, and writes no marker.
//
// Each renewal also passes where the session works (SMD-5193, migration 167):
// the worktree's name, the session's id, and its branch once renewClaims
// reads it as the claim's own, so a reader of the claim needn't parse its
// label. The brain keeps the latest place it is told.

export const CLAIMS_DIRNAME = ".work-claims";
const CLAIM_TOKEN_RE = /^wc_[0-9a-f]{64}$/i;
const UUID_ONLY_RE = new RegExp(`^${UUID}$`, "i");
const CLAIM_FILE_RE = new RegExp(`^(${UUID})\\.json$`, "i");
/** Any token-shaped run, masked out of what the hook says — a server's words, a ticket, a path (review pass 1: an echo reached the log). */
const scrubTokens = (s) => String(s).replace(/wc\\?_[0-9a-f]{8,}/gi, "wc_[masked]");
/** The server's default lease (migration 115), which a renewal without lease_seconds sets. */
const DEFAULT_LEASE_S = 14_400;
/** How often a working session renews a claim: a quarter of its lease, between one minute and an hour. */
export const renewEveryMs = (leaseS) => Math.min(60, Math.max(1, leaseS / 240)) * 60_000;
/** A checkpoint renews whatever was not attempted in the last minute. */
const CHECKPOINT_RENEW_MS = 60_000;
const CLAIM_STATE_DIR = () => join(STATE_DIR, "claims");
const claimStatePath = (id) => join(CLAIM_STATE_DIR(), `${id}.json`);
function readClaimState(id) { try { return JSON.parse(readFileSync(claimStatePath(id), "utf8")); } catch { return {}; } }
function writeClaimState(id, st) {
  try { mkdirSync(CLAIM_STATE_DIR(), { recursive: true, mode: 0o700 }); writeFileSync(claimStatePath(id), JSON.stringify(st), { mode: 0o600 }); } catch { /* a stamp failure only means an earlier renewal */ }
}
const lstatOf = (p) => { try { return lstatSync(p); } catch { return null; } };

// ── Stamps (SMD-4596) ────────────────────────────────────────────────────────
/** A prompt's stamp has this much time, the claude-code hook's own 10 s; one with no answer by then is dropped, and the next prompt's is a new one. */
export const STAMP_BUDGET_MS = 10_000;
/** A stamp the brain answered, landed or refused, is not sent again for this long, unless the agent's own `maintainer` stamp passed the claims hook since. */
export const STAMP_EVERY_MS = 10 * 60_000;
/** A stamp sent and not yet answered, or dropped, is not sent again for this long. */
export const STAMP_RETRY_MS = 60_000;
/** How long a brain with no set_claim_waiting is remembered as one: then one stamp asks again. */
export const NO_STAMP_TOOL_MS = 6 * 3_600_000;
/** The memory's file, in the brain's own state. Its name is no claim id. */
const noStampToolPath = () => join(CLAIM_STATE_DIR(), "no-stamp-tool.json");
/** Whether this brain is remembered as having no set_claim_waiting: said within NO_STAMP_TOOL_MS, and not from a clock ahead of this one. */
function stampToolAway(now = Date.now()) {
  let at;
  try { at = JSON.parse(readFileSync(noStampToolPath(), "utf8"))?.at; } catch { return false; }
  return Number.isFinite(at) && at <= now && now - at < NO_STAMP_TOOL_MS;
}
/** Remember it, and say so the first time alone: a probe that finds the same after the memory lapsed renews it in silence. */
function noteNoStampTool(why) {
  const first = !existsSync(noStampToolPath());
  try { mkdirSync(CLAIM_STATE_DIR(), { recursive: true, mode: 0o700 }); writeFileSync(noStampToolPath(), JSON.stringify({ at: Date.now() }), { mode: 0o600 }); } catch { return; /* not remembered: the next prompt asks again, and says nothing new */ }
  if (first) log(`claims: no stamps on this brain — ${why}; renewals go on as before, and a stamp asks again every ${NO_STAMP_TOOL_MS / 3_600_000} hours, in silence until the brain answers one`);
}
/**
 * A worktree with several live claims is stamped by its agent, not the hook, and the log says so once in
 * NO_STAMP_TOOL_MS: the memory of having said it, a file to a worktree, named by a digest of the worktree's path (no
 * claim id, and no path), in the first brain's state, where a skipped claim is logged too.
 */
const severalPath = (root) => join(CLAIM_STATE_DIR(), `several-claims-${createHash("sha256").update(root).digest("hex").slice(0, 16)}.json`);
function noteSeveral(root, n, now) {
  let at;
  try { at = JSON.parse(readFileSync(severalPath(root), "utf8"))?.at; } catch { at = undefined; }
  if (Number.isFinite(at) && at <= now && now - at < NO_STAMP_TOOL_MS) return;
  try { mkdirSync(CLAIM_STATE_DIR(), { recursive: true, mode: 0o700 }); writeFileSync(severalPath(root), JSON.stringify({ at: now }), { mode: 0o600 }); } catch { /* said again at the next prompt */ }
  log(`claims: no stamp at a prompt in this worktree — it holds ${n} live claims, and a prompt does not say which it is about: the agent stamps each itself (the claim rule, step 5). Said once in ${NO_STAMP_TOOL_MS / 3_600_000} hours; with one live claim the hook stamps it again`);
}
const forgetSeveral = (root) => { try { unlinkSync(severalPath(root)); } catch { /* none */ } };
/** The brain answered a stamp: the memory goes, and the log says stamping began if there was one. */
function noteStampTool() {
  if (!existsSync(noStampToolPath())) return;
  try { unlinkSync(noStampToolPath()); } catch { return; }
  log("claims: this brain answers set_claim_waiting now: stamps begin");
}

/**
 * The worktree holding `dir`, its symlinks resolved: the nearest directory up
 * with a `.git` (a checkout's directory, a worktree's file); null outside one.
 * The nearest, always: this repo's worktrees live inside its main checkout,
 * and a walk past a worktree's own `.git` renewed the checkout's claims from
 * every sibling session (review pass 2, undoing pass 1's walk past a nested repo).
 */
export function worktreeRoot(dir) {
  if (typeof dir !== "string" || !isAbsolute(dir)) return null;
  let d = dir;
  try { d = realpathSync(dir); } catch { /* gone: walk the path as given */ }
  for (;; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return null;
  }
}

// ── The claim's place (SMD-5193, migration 167) ──────────────────────────────
//
// Each renewal passes where its holder works: the worktree's directory name, its
// git branch (only once renewClaims reads it as the claim's own), and the
// session's id where the hook was given one. The brain keeps
// the latest it was told, so a renewal from a worktree keeps a claim's place
// current. A field past the server's own bound is not sent: one there is not
// recorded and only adds a line, and one over 4000 characters would refuse the
// whole renewal (the server's schema) and let the claim lapse.

/** The server's bounds (migration 167's ob1_work_claim_place), in characters as Postgres counts them (code points): a longer field is not sent. */
export const PLACE_BOUNDS = Object.freeze({ worktree: 200, branch: 255, session: 100 });
/** A session id as the hook passes one: the harness's id, no white space or path, no longer than its bound. */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
/** Whether `v` is a session id the hook passes: shaped as one, and not a claim token (`wc_…`) given in its place by mistake. */
export const sessionIdOk = (v) => typeof v === "string" && SESSION_ID_RE.test(v) && !/^wc_/i.test(v);
/** Whether `v` is text worth sending for a place field: not blank, no control character, inside its bound. */
const placeText = (v, bound) => typeof v === "string" && v.trim() !== "" && !/\p{Cc}/u.test(v) && [...v].length <= bound;

/** A regular file's text, read through a handle that follows no link and never waits on a FIFO; null otherwise. */
function regularText(path) {
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 65_536) return null;
    return readFileSync(fd, "utf8");
  } catch { return null; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
}

/**
 * The branch checked out in the worktree at `root`, read from its git files
 * (no git run): `.git` a directory (a checkout) or a file naming its gitdir (a
 * linked worktree), then that gitdir's HEAD. Null for a detached HEAD, or
 * anything it can't read.
 */
export function branchOf(root) {
  if (typeof root !== "string" || !isAbsolute(root)) return null;
  const dotGit = join(root, ".git");
  const st = lstatOf(dotGit);
  let gitdir;
  if (st?.isDirectory()) gitdir = dotGit;
  else if (st?.isFile()) {
    const m = /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(regularText(dotGit) ?? "");
    if (!m) return null;
    gitdir = isAbsolute(m[1]) ? m[1] : join(root, m[1]);
  } else return null;
  const head = /^ref: refs\/heads\/(\S+)\s*$/.exec(regularText(join(gitdir, "HEAD")) ?? "");
  return head ? head[1] : null;
}

/**
 * Whether `branch` names `ticket` as a word of its own, case folded (`me/smd-12-words` names SMD-12, not SMD-1 or
 * SMD-123): the sign that the branch checked out is the claim's own (SMD-5193 PR 2 review pass 5).
 */
export function branchNamesTicket(branch, ticket) {
  if (typeof branch !== "string" || typeof ticket !== "string" || !/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(ticket.trim())) return false;
  return new RegExp(`(?:^|[^A-Za-z0-9])${ticket.trim()}(?![0-9])`, "i").test(branch);
}

/**
 * The place a renewal from the worktree at `root` passes: `worktree` (its
 * directory's name), `branch` (as branchOf reads it) and `session` (the
 * harness's session id, when given and shaped as one), each only where known
 * and inside PLACE_BOUNDS. An empty object when none is.
 */
export function placeOf(root, session) {
  const place = {};
  const worktree = typeof root === "string" && isAbsolute(root) ? basename(root) : null;
  if (placeText(worktree, PLACE_BOUNDS.worktree)) place.worktree = worktree;
  const branch = branchOf(root);
  if (placeText(branch, PLACE_BOUNDS.branch)) place.branch = branch;
  if (sessionIdOk(session) && placeText(session, PLACE_BOUNDS.session)) place.session = session;
  return place;
}

/**
 * What a landed renewal's reply says of the place it passed, as a note for its
 * log line, or "" when the place was recorded (or none was passed, or the
 * reply carries no facts to tell by). `placeUnrecorded` is the server's own
 * cause (store.ts's ClaimAnswer): `before_167` (a database without migration
 * 167) and `fill_missing` recorded none of it, `not_filled` recorded all but
 * the fields `placeFields` names, and none where it names none (the fill
 * failed; review pass 2). A claim echoed without a `worktree` key at
 * all comes from server code before SMD-5193, which drops the fields unread.
 * `claim_changed` is no note: renewClaim reads it as a claim that may have ended.
 */
function placeNote(place, sc) {
  if (!Object.keys(place).length || !sc || typeof sc !== "object") return "";
  const code = typeof sc.placeUnrecorded === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(sc.placeUnrecorded) ? sc.placeUnrecorded : undefined;
  if (code) {
    const fields = sc.placeFields && typeof sc.placeFields === "object" && !Array.isArray(sc.placeFields)
      ? Object.entries(sc.placeFields).filter(([k, v]) => k in PLACE_BOUNDS && typeof v === "string" && /^[a-z_]{1,40}$/.test(v)).map(([k, v]) => `${k} ${v}`)
      : [];
    // "Not all" only where a field sent was recorded: one the fill named for every field sent recorded none (review pass 5).
    const some = code === "not_filled" && fields.length > 0 && Object.keys(place).some((k) => !(k in sc.placeFields));
    return ` (its place ${some ? "not all" : "not"} recorded: ${code}${fields.length ? `, ${fields.join(", ")}` : ""})`;
  }
  const claim = sc.claim;
  if (claim && typeof claim === "object" && !Array.isArray(claim) && !("worktree" in claim)) return " (its place not recorded: this brain's server code is from before SMD-5193, and drops the fields unread)";
  return "";
}

/**
 * The token files a worktree holds: `{ path, claim }`, or `{ path, bad }`
 * naming what is wrong — never the token. Only `<claim id>.json`, a regular
 * file of one link in a real directory, read through a handle opened without
 * following a link: a symlink (review pass 1) or a hardlink (review pass 4)
 * could point the hook's change at another file or send another tree's token.
 * A claim keeps the file's device and inode, so a later change acts on that
 * same file or on none. Markers the hook writes (`.ended.json`,
 * `.blocked.json`) are passed over.
 */
export function claimFiles(root) {
  const dir = join(root, CLAIMS_DIRNAME);
  const st = lstatOf(dir);
  if (!st) return [];
  if (!st.isDirectory()) return [{ path: dir, bad: st.isSymbolicLink() ? "a symlink, not a directory: make it a directory of its own" : "not a directory" }];
  let names;
  try { names = readdirSync(dir); } catch (e) { return [{ path: dir, bad: `unreadable (${e?.code ?? "error"})` }]; }
  return names.filter((n) => n.endsWith(".json") && !n.endsWith(".ended.json") && !n.endsWith(".blocked.json")).sort().map((n) => {
    const path = join(dir, n);
    const named = CLAIM_FILE_RE.exec(n)?.[1]?.toLowerCase();
    if (!named) return { path: join(dir, scrubTokens(n)), bad: "not named <claim id>.json" };
    let fd, raw, file;
    try {
      fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
      file = fstatSync(fd);
      if (!file.isFile() || file.nlink !== 1) return { path, id: named, bad: "not a regular file of one link (a symlink or a hardlink?)" };
      raw = readFileSync(fd, "utf8");
    } catch (e) {
      return { path, id: named, bad: e?.code === "ELOOP" || e?.code === "EMLINK" ? "not a regular file of one link (a symlink or a hardlink?)" : `unreadable (${e?.code ?? "error"})` };
    } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
    let c;
    try { c = JSON.parse(raw); } catch { return { path, id: named, bad: "not JSON" }; }
    if (!c || typeof c !== "object" || Array.isArray(c)) return { path, id: named, bad: "not a JSON object" };
    if (typeof c.id !== "string" || !UUID_ONLY_RE.test(c.id)) return { path, id: named, bad: `no claim id (a uuid) in "id"` };
    if (c.id.toLowerCase() !== named) return { path, id: named, bad: `its "id" is not the claim its name says` };
    if (typeof c.token !== "string" || !CLAIM_TOKEN_RE.test(c.token)) return { path, id: named, bad: `no token (wc_ and 64 hex digits) in "token"` };
    if (c.lease_seconds != null && !(Number.isInteger(c.lease_seconds) && c.lease_seconds >= 60 && c.lease_seconds <= 604_800)) return { path, id: named, bad: `a "lease_seconds" that is not 60 to 604800` };
    if (c.server == null) return { path, id: named, bad: `no "server": the MCP server the claim was made through, which picks the brain it is renewed on` };
    if (!(typeof c.server === "string" && CONNECTOR_RE.test(c.server))) return { path, id: named, bad: `a "server" that is no MCP server's name` };
    const text = (v) => (typeof v === "string" && v.trim() ? scrubTokens(oneLine(v)).slice(0, 100) : undefined);
    return { path, claim: { id: named, token: c.token.toLowerCase(), ticket: text(c.ticket), piece: text(c.piece), lease: c.lease_seconds ?? undefined, server: c.server, dev: file.dev, ino: file.ino } };
  });
}

/** A claim as the log names it: its work and its id, never its token. */
const claimLabel = (c) => `${c.ticket ? `${c.ticket}${c.piece ? ` ${c.piece}` : ""} ` : ""}(claim ${c.id})`;
/** The marker beside a token file: `<id>.ended.json`, `<id>.blocked.json`. */
const markerPath = (path, kind) => path.replace(/\.json$/, `.${kind}.json`);

/**
 * The brain a claim is renewed on: the one whose `connector` is the token
 * file's `server`, if it has a claim key — one brain or several, the same
 * rule, so a token goes to no brain that did not issue it. Passes 1 and 2 each
 * special-cased a shape and each leaked or skipped (review pass 3). A skip says
 * which: no brain with that connector, its claim key missing or unreadable
 * (review pass 4), or OB1_BRAIN_URL's brain. `{ brain }` or `{ skip }`.
 */
function brainForClaim(claim, brains) {
  const b = brains.find((x) => x.cfg.connector === claim.server);
  if (b?.cfg.claimKey) return { brain: b };
  if (b) return { skip: b.cfg.claimKeyError ? `claims are off on brain "${b.name}": ${b.cfg.claimKeyError}` : `brain "${b.name}" (connector "${claim.server}") has no claim_key` };
  if (process.env.OB1_BRAIN_URL) return { skip: `OB1_BRAIN_URL is set, and its brain renews no claims (it has no connector to match "${claim.server}")` };
  // Both said at once: fixing the connector should not be what reveals the claim key's own fault (review pass 5).
  const off = brains.find((x) => x.cfg.claimKeyError);
  return { skip: `no brain in ${CONFIG_PATH} has connector "${claim.server}" — give the brain your agents claim through that connector and a claim_key${off ? `; claims are also off on brain "${off.name}": ${off.cfg.claimKeyError}` : ""}` };
}

/** A call the key may not make, as the server answers it: a JSON-RPC -32602 envelope (what the real server sends, review pass 4) or an isError result in the SDK's words. */
const TOOL_REFUSED_RE = /\bTool \S+ (?:not found|disabled)\b/;
/** A renewal's words when it revived a lapsed claim after claims were made or renewed on its work, or couldn't read them, or couldn't read whether it had lapsed (the server's since SMD-3654). */
const REVIVED_COVERED_RE = /\b(?:It had lapsed at \S+, and (?:since then .* made or renewed on its work|the claims made or renewed on its work since could not be read)|Whether it had lapsed could not be read)\b/;
/** A reply's words for claim_changed (render.ts placeText): a claim or renewal landed, then the claim ended or changed hands before its place was recorded. */
const CLAIM_CHANGED_RE = /\bwas not recorded: the claim ended or changed hands between this call and the place's\b/;
/** A claim's ticket or piece as 115 compares it: control characters made spaces, soft hyphen and zero-width marks gone, runs of white space one, trimmed, case-folded. */
const cleanWork = (v) => String(v ?? "").replace(/\p{Cc}/gu, " ").replace(/[\u00AD\u200B\u2060\uFEFF]/g, "").replace(/\s+/gu, " ").trim().toLowerCase();
/** A renewal's log note for a lapse nothing was claimed or renewed in, from the reply or the hook's own check; renewOne looks for its head so it is said once. */
const QUIET_LAPSE_HEAD = " (it had lapsed at ";
const quietLapse = (at) => `${QUIET_LAPSE_HEAD}${at}; no other claim was made or renewed on its work meanwhile)`;
/** The pointers a claim reply ends with since SMD-5061, to its sections of the claim rule's reference: one, or two in a row. */
const CLAIM_RULES_TAIL_RE = /(?: \(claim rules: docs\/work-claims\.md, "[^"\n]{1,80}"\)){1,2}$/;
/** A reply's words cut at `n` characters, saying so with "…", its trailing pointers not counted and kept whole after the cut (SMD-5061). */
const cutSaid = (s, n) => {
  const tail = CLAIM_RULES_TAIL_RE.exec(s)?.[0] ?? "";
  const words = s.slice(0, s.length - tail.length);
  return words.length <= n ? s : `${words.slice(0, n)}…${tail}`;
};
/**
 * A marker's words, cut where a marker is, saying so: a cut list of claims read as the whole one (review pass 2;
 * WORK_CLAIMED's too, review pass 3). A reply's trailing pointers to the claim rule's reference are not counted and
 * stay whole after a cut (SMD-5061): the reply's own last sentence is what the limit was set to keep.
 */
const markerSaid = (s) => {
  const tail = CLAIM_RULES_TAIL_RE.exec(s)?.[0] ?? "";
  const words = s.slice(0, s.length - tail.length);
  return words.length <= 600 ? s : `${words.slice(0, 540)}… (cut here: list_claims with include_ended shows every claim)${tail}`;
};
/** A time as the server writes one, and a real one (isTime), nothing else: it goes into the log and the hook's record. */
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const isTime = (v) => typeof v === "string" && ISO_TIME_RE.test(v) && Number.isFinite(Date.parse(v));
/**
 * When CLAIM_UNATTRIBUTED says the claim `id` had lapsed (SMD-3705): its
 * `lapsedAt`, from the reply's facts, else from its words, for a harness that
 * hands a hook the text alone. Undefined for another claim's, or none.
 */
function unattributedLapse(sc, text, id) {
  let at;
  if (sc?.code === "CLAIM_UNATTRIBUTED") at = String(sc.id).toLowerCase() === id ? sc.lapsedAt : undefined;
  else {
    const m = new RegExp(`^Refused: claim (${UUID}) was made under this key's agent id\\b.*? It had lapsed at (\\S+?), and stays lapsed until a renewal lands\\b`, "i").exec(text);
    at = m && m[1].toLowerCase() === id ? m[2] : undefined;
  }
  // Past, give or take five minutes of the two clocks' skew: one further off is no lapse (review pass 3).
  return isTime(at) && Date.parse(at) <= Date.now() + 300_000 ? at : undefined;
}
/** CLAIM_UNATTRIBUTED in the log, from the reply's facts: the brain's words run past markerSaid's cut once a lapse is in them (SMD-3807). */
const unattributedSaid = (cause, lapsedAt) => `CLAIM_UNATTRIBUTED (${cause}): the agent registry ${cause === "registry_away" ? "did not give the claim key's agent id just now; renewals retry" : "cannot give the claim key's agent id until an operator acts (the server's log says why): tell the user"}${lapsedAt ? `; it had lapsed at ${lapsedAt}, and until a renewal lands a claim on exactly its work can take it over` : ""}`;
/** A tool result's structuredContent, from any shape resultText reads; undefined without one. */
function resultFacts(resp) {
  if (typeof resp === "string") { try { return resultFacts(JSON.parse(resp)); } catch { return undefined; } }
  if (!resp || typeof resp !== "object" || Array.isArray(resp)) return undefined;
  const sc = resp.structuredContent ?? resultFacts(resp.result);
  return sc && typeof sc === "object" && !Array.isArray(sc) ? sc : undefined;
}
const toolRefused = (text) => (SDK_ERROR_RE.test(text) || /^JSON-RPC -3260[12]\b/.test(text)) && TOOL_REFUSED_RE.test(text);

/**
 * One renewal through the brain's claim key. `ok` with the new expiry;
 * `ended` — the claim was released, by its holder, an operator, or a takeover
 * after it lapsed (stop work on it); `blocked` — WORK_CLAIMED: lapsed while
 * another claim covers its work, which 115 renews once that claim ends, so the
 * token is kept but the agent must be told before it renews again (review
 * passes 1 and 4); `keep` — anything else, the token kept: the brain away, the
 * registry away, a key that is not the holder's, a claim this brain does not
 * have. Each with a line for the log: the code first, the token never.
 * `place` (placeOf) goes with the call, and a landed renewal's line says
 * where it was not recorded (SMD-5193). A renewal that landed but was
 * answered `claim_changed` is `ended` where the reply's claim reads released,
 * else `keep` with `due`: not counted as renewed, and tried again in a minute.
 */
export async function renewClaim(cfg, claim, place = {}) {
  const what = claimLabel(claim);
  const cannot = { keep: true, line: `kept: ${what} — the claim key cannot call renew_claim: a key without write scope, or a brain from before SMD-3598` };
  let result;
  try { result = await rpc({ ...cfg, key: cfg.claimKey }, "tools/call", { name: "renew_claim", arguments: { id: claim.id, token: claim.token, ...(claim.lease ? { lease_seconds: claim.lease } : {}), ...place } }, 15_000); }
  catch (e) {
    const msg = String(e?.message ?? e);
    return toolRefused(msg) ? cannot : { keep: true, line: `kept: ${what} — ${scrubTokens(oneLine(msg)).slice(0, 200)}` };
  }
  const text = textOfResult(result);
  if (!result?.isError) {
    // A time, or none: a brain's words go into the state and the log unmasked (review pass 3).
    const at = [result?.structuredContent?.claim?.expiresAt, /\buntil (\S+)/.exec(text)?.[1]].find(isTime);
    // Renewed, but it had lapsed and claims were made on its work meanwhile (or they, or whether it had lapsed, couldn't be read) — the server
    // says so since SMD-3654: renewed, and marked as a covered claim is, so the agent hears it before carrying on.
    const lapsed = result?.structuredContent?.lapsed;
    const covered = lapsed && (lapsed.at === null || lapsed.claimedSince === null || (Array.isArray(lapsed.claimedSince) && lapsed.claimedSince.length));
    const coveredSaid = covered ? markerSaid(`CLAIMED_WHILE_LAPSED: ${scrubTokens(oneLine(text))}`) : undefined;
    const coveredTail = () => ` — but ${coveredSaid.replace(new RegExp(`^CLAIMED_WHILE_LAPSED: Renewed your claim .*?\\(claim ${UUID}\\)\\.\\s*`, "i"), "").replace(/^(It|Whether) /, (w) => w.toLowerCase())} (renewals wait until the .blocked.json beside its token file is deleted)`;
    // The renewal landed, but the claim ended or changed hands before its place was recorded (SMD-5193 PR 2 review
    // passes 1-3): the reply's claim is the claim as it stands now. Released there, it ended, as CLAIM_RELEASED says,
    // in the hook's words first (the server's own begin "Renewed", which would read as good news). Else no renewal is
    // counted: kept with the reply's expiry (the old one may read as a lapse), tried again in a minute (`due`), and
    // marked first if the renewal revived it after claims were made on its work, so that warning isn't lost.
    const facts = resultFacts(result);
    // Read off the facts, or the server's words where a harness or proxy dropped them, as the agent's own call is (review pass 5).
    if (facts?.placeUnrecorded === "claim_changed" || CLAIM_CHANGED_RE.test(text)) {
      const now = facts?.claim && typeof facts.claim === "object" ? facts.claim : {};
      if (now.state === "released" || isTime(now.releasedAt)) {
        const said = markerSaid(`CLAIM_RELEASED: the claim was released before its place was recorded (claim_changed), after the brain renewed it; stop work on it. The brain's reply: ${scrubTokens(oneLine(text))}`);
        return { ended: { code: "CLAIM_RELEASED", message: said }, line: `ended: ${what} — the brain renewed it, then released it before its place was recorded (claim_changed)` };
      }
      const kept = `kept: ${what} — the brain renewed it, then said it ended or changed hands before its place was recorded (claim_changed); not counted as renewed, and renewed again in a minute to learn which`;
      return { keep: true, due: true, expiresAt: at, ...(covered ? { blocked: { code: "CLAIMED_WHILE_LAPSED", message: coveredSaid }, line: `${kept}${coveredTail()}` } : { line: kept }) };
    }
    const o = { ok: true, expiresAt: at, line: `renewed ${what}${at ? ` until ${at}` : ""}${placeNote(place, resultFacts(result))}` };
    if (covered) return { ...o, blocked: { code: "CLAIMED_WHILE_LAPSED", message: coveredSaid }, line: `${o.line}${coveredTail()}` };
    // A lapse with nothing since is said in the log too: the agent's own renewal after it sees a live claim, and the
    // rule's search after a lapse needs to know there was one (review pass 2).
    if (lapsed && typeof lapsed.at === "string") o.line += quietLapse(lapsed.at);
    return o;
  }
  const code = typeof result?.structuredContent?.code === "string" ? result.structuredContent.code : undefined;
  // Long enough for the server's last sentence (review pass 4: 300 cut "Your claim lapsed before another covered its work").
  const said = markerSaid(`${code ? `${code}: ` : ""}${scrubTokens(oneLine(text))}`);
  if (toolRefused(text)) return cannot;
  if (code === "CLAIM_RELEASED") return { ended: { code, message: said }, line: `ended: ${what} — ${said}` };
  if (code === "WORK_CLAIMED") return { whole: scrubTokens(oneLine(text)), blocked: { code, message: said }, line: `blocked: ${what} — ${said} (stop work and tell the user; a .blocked.json beside its token file says so, and renewals wait until it is deleted)` };
  // The registry away: a lapse it reports is recorded and checked (renewOne, SMD-3807). An error with no facts at all,
  // an SDK's or another server's, is kept below (review pass 1: it threw, and the claims after it went unrenewed).
  const cause = result.structuredContent?.cause;
  if (code === "CLAIM_UNATTRIBUTED" && typeof cause === "string" && /^[a-z_]{1,40}$/.test(cause)) {
    const lapsedAt = unattributedLapse(result.structuredContent, text, claim.id);
    return { keep: true, lapsedAt, cause, line: `kept: ${what} — ${unattributedSaid(cause, lapsedAt)}` };
  }
  if (code === "CLAIM_NOT_YOURS") return { keep: true, line: `kept: ${what} — ${said}${result.structuredContent.ownKey ? "" : " (claim_key must be the very key the agent claimed with — its connector's own)"}` };
  if (code === "CLAIM_NOT_FOUND") return { keep: true, line: `kept: ${what} — ${said} (the brain whose connector is "${claim.server}" has no such claim: was it made through another server?)` };
  return { keep: true, line: `kept: ${what} — ${said}` };
}

/** The server's words for a brain whose database is from before migration 158 (render.ts setClaimWaitingHint): the tool is there, the store is not. */
const NO_STAMP_STORE_RE = /\bmigration 158\b.*\bis not applied\b/;
/**
 * One `work` stamp through the brain's claim key (SMD-4596), inside
 * `timeoutMs`. `done` — the brain answered: `stamped` (the state changed),
 * unchanged, or `refused` with its code; `noTool` — this brain has no
 * set_claim_waiting, or its database no migration 158; `dropped` — no answer
 * in time, the brain away, or an error that is no refusal. A line for the log
 * where there is one to write: the token never. No marker, whatever the
 * answer: the renewal is what tells the agent a claim ended.
 */
export async function stampClaim(cfg, claim, timeoutMs = STAMP_BUDGET_MS) {
  const what = claimLabel(claim);
  const noTool = { noTool: "the claim key cannot call set_claim_waiting: a brain from before SMD-4596 (migrations 158 and 159), or a key without write scope" };
  let result;
  try { result = await rpc({ ...cfg, key: cfg.claimKey }, "tools/call", { name: "set_claim_waiting", arguments: { id: claim.id, token: claim.token, state: "work" } }, timeoutMs); }
  catch (e) {
    const msg = String(e?.message ?? e);
    if (toolRefused(msg)) return noTool;
    return { dropped: true, line: `stamp dropped: ${what} — ${e?.name === "AbortError" || e?.name === "TimeoutError" ? `no answer within ${Math.round(timeoutMs / 100) / 10} s` : scrubTokens(oneLine(msg)).slice(0, 200)}; the next prompt stamps again` };
  }
  const text = textOfResult(result);
  if (toolRefused(text)) return noTool;
  if (result?.isError && NO_STAMP_STORE_RE.test(text)) return { noTool: "its database is from before migration 158" };
  if (!result?.isError) {
    const stamped = result?.structuredContent?.outcome === "stamped" || /^Stamped /.test(text);
    return { done: true, stamped, ...(stamped ? { line: `stamped ${what} in work` } : {}) };
  }
  const code = typeof result?.structuredContent?.code === "string" && /^[A-Z_]{1,40}$/.test(result.structuredContent.code) ? result.structuredContent.code : undefined;
  const said = scrubTokens(oneLine(text));
  // A refusal is the brain's answer about this claim; anything else (its store away, an SDK's error) may mend, so it is asked again sooner.
  // A refusal's own words up to 600, a marker's limit: a closed ticket's runs past 300 before its pointer (SMD-5061 review
  // pass 2). Anything else carries no pointer and keeps its 300 (review pass 3).
  if (code?.startsWith("CLAIM_") || code?.startsWith("REFUSED") || /^\s*Refused\b/.test(text)) return { done: true, refused: code ?? "refused", line: `stamp refused: ${what} — ${code ? `${code}: ` : ""}${cutSaid(said, 600)} (no marker is written for a stamp: the renewal says where the claim stands)` };
  return { dropped: true, line: `stamp dropped: ${what} — ${said.slice(0, 300)}; the next prompt stamps again` };
}

/** No marker beside the token file: a claim with one is the agent's to hear about first, and no stamp touches it. */
const unmarked = (f) => !existsSync(markerPath(f.path, "blocked")) && !existsSync(markerPath(f.path, "ended"));
/** Live by the hook's record: the expiry its last renewal gave is still to come. */
const liveByRecord = (st, now) => isTime(st.expiresAt) && Date.parse(st.expiresAt) > now;
/**
 * Whether a claim is one a prompt could stamp: the hook's record shows it
 * live — its last renewal, the hook's or the agent's own, landed, and the
 * expiry it gave is still to come — with no marker beside its token file. A
 * claim the hook would check before it renews (lapsed), could not renew (the
 * brain or its registry away), or holds back (blocked, ended) is not the
 * stamp's to touch, and does not count among a worktree's live claims.
 */
function stampable(f, st, now) {
  if (!unmarked(f) || !liveByRecord(st, now)) return false;
  return Number.isFinite(st.ok) && st.ok >= (st.at ?? 0);
}
/**
 * Whether a prompt stamps the worktree's one stampable claim `work` now. Not
 * on a brain remembered as having no such tool. And not again within
 * STAMP_EVERY_MS of an answer, or STAMP_RETRY_MS of an attempt: the agent's
 * own `maintainer` stamp, seen by the claims hook, clears both.
 */
function stampDue(st, now) {
  if (now - (st.stampAt ?? 0) < STAMP_RETRY_MS) return false;
  if (Number.isFinite(st.stampDone) && now - st.stampDone < STAMP_EVERY_MS) return false;
  return !stampToolAway(now);
}
/**
 * The same, asked again by the run that sends it (the hook's child, a moment
 * after the prompt): still no marker, still live by the record, the brain not
 * found without the tool meanwhile, and no stamp of the agent's own seen
 * since this one was chosen — that one is newer, and the hook's would undo it.
 */
function stampStill(f, st, now) {
  if (!unmarked(f) || !liveByRecord(st, now)) return false;
  if ((st.stampSeen ?? 0) >= (st.stampAt ?? 0)) return false;
  return !stampToolAway(now);
}

/** Send one chosen stamp and record what came of it. Never a marker, and nothing of the token. */
async function stampOne(b, f, timeoutMs) {
  useStateRoot(b.root);
  const now = Date.now();
  if (!stampStill(f, readClaimState(f.claim.id), now)) return;
  const o = await stampClaim(b.cfg, f.claim, timeoutMs);
  useStateRoot(b.root);
  if (o.noTool) { noteNoStampTool(o.noTool); return; }
  if (o.done) {
    noteStampTool();
    const { stampSaid: was, ...st } = readClaimState(f.claim.id);
    // A refusal is said when it is new, not at each attempt: the same code again is the same news.
    if (o.refused && was === o.refused) o.line = undefined;
    // The agent's own stamp seen while this one was on its way is the newer word: the interval does not start, so the next prompt stamps.
    const overtaken = (st.stampSeen ?? 0) >= now;
    writeClaimState(f.claim.id, { ...st, ...(overtaken ? {} : { stampDone: Date.now() }), ...(o.refused ? { stampSaid: o.refused } : {}) });
  }
  if (o.line) log(`claims: ${o.line}`);
}

/** The token a token file holds now, read through a handle that follows no link and opens only a regular file; "" when it can't be read. */
function tokenNow(path) {
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return "";
    return String(JSON.parse(readFileSync(fd, "utf8"))?.token ?? "").toLowerCase();
  } catch { return ""; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
}

/**
 * A marker beside the token file — `<id>.<kind>.json` with the work, the code,
 * the brain's words and when, never the token — written to a fresh file,
 * created exclusively, and renamed into place, so a symlink planted at either
 * name is refused or replaced, never followed (review pass 1). Only while the
 * token file still holds the token the call was made with, read through a
 * no-follow handle. Not tied to the inode read: an agent rewriting the file
 * mid-call (step 5's lease, `jq … > tmp && mv`) gives it a new one, and a lost
 * blocked marker let the claim be revived silently (review pass 5).
 */
function writeMarker(path, claim, kind, body) {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    if (tokenNow(path) !== claim.token) return false;
    writeFileSync(tmp, `${JSON.stringify({ id: claim.id, ticket: claim.ticket, piece: claim.piece, [kind]: { ...body, at: new Date().toISOString() } }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(tmp, markerPath(path, kind));
    return true;
  } catch {
    try { unlinkSync(tmp); } catch { /* none */ }
    return false;
  }
}

/** An ended claim's token file becomes `<id>.ended.json`, the token dropped: it proves nothing now. Whether it was ended. */
function endClaimFile(path, claim, ended) {
  if (!writeMarker(path, claim, "ended", ended)) return false;
  try { unlinkSync(path); } catch { /* gone */ }
  return true;
}

/**
 * Close `p` to `mode` if others can read it, through a handle opened with
 * O_NOFOLLOW and O_NONBLOCK (and `extra`, O_DIRECTORY for the directory):
 * fstat and fchmod act on what was opened — a regular file or a directory,
 * never a symlink's target or a FIFO (review passes 2 and 3) — and a file only
 * when it is the one the claim was read from, one link, same inode (review
 * pass 4: a hardlink swapped in lent it another file). Whether it changed anything.
 */
function closeUp(p, mode, extra, claim) {
  let fd;
  try {
    fd = openSync(p, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK | extra);
    const st = fstatSync(fd);
    if (!(st.isFile() || st.isDirectory()) || !(st.mode & 0o077)) return false;
    if (claim && (st.nlink !== 1 || st.dev !== claim.dev || st.ino !== claim.ino)) return false;
    fchmodSync(fd, mode);
    return true;
  } catch { return false; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
}

/** Two claims' work overlaps: the same piece, or either is the whole ticket — 115's rule, by the pieces' words (case folded, white space collapsed). */
const pieceKey = (p) => (typeof p === "string" ? p.trim().replace(/\s+/g, " ").toLowerCase() : "");
const overlaps = (a, b) => !pieceKey(a.piece) || !pieceKey(b.piece) || pieceKey(a.piece) === pieceKey(b.piece);

/** A note for a blocked line whose claim in the way is this worktree's own (its id among the token files): the rule says release the older one (review pass 5). */
function ownPieceNote(text, root, claimId) {
  const own = new Set(claimFiles(root).map((f) => f.claim?.id).filter(Boolean));
  const mine = [...String(text).matchAll(new RegExp(UUID, "gi"))].map((m) => m[0].toLowerCase()).find((id) => id !== claimId && own.has(id));
  return mine ? ` The claim in the way, ${mine}, is this worktree's own: release the older claim and delete its files.` : "";
}

/**
 * Before reviving a claim the hook's own record shows lapsed — its last known
 * expiry past — list the ticket's claims, ended ones included: a brain from
 * before SMD-3654 revives a lapsed claim without saying so, and the hook's
 * renewal at a resuming prompt would otherwise erase the lapse the rule's check
 * looks for (review pass 5, against a real server). Live (the agent renewed it)
 * or lapsed with no claim on overlapping work made or renewed since: renew. A
 * claim made before the lapse and revived during it counts (review pass 2 of
 * SMD-3654: it was missed). Lapsed with one: `blocked`, the marker written as
 * for WORK_CLAIMED, naming each claim's id and its state so the agent can
 * match it against the claim named after the user's decision. Can't tell:
 * `keep`, its line, and `reason`, why alone, for a line of renewOne's own
 * (SMD-3807 review pass 2: a " — " in a piece split the line). `markerNote`
 * goes into the marker after "not renewed", ahead of its cut: an operator's
 * part, when the renewal just tried met the registry waiting on one.
 */
async function lapseCheck(cfg, claim, knownExpiry, markerNote = "") {
  if (!claim.ticket) return { note: ` (its token file names no ticket, so claims made while it lapsed at ${knownExpiry} were not checked)` };
  const unchecked = (reason) => ({ keep: `kept: ${claimLabel(claim)} — its record shows it lapsed at ${knownExpiry}, and ${reason}`, reason });
  let result;
  try { result = await rpc({ ...cfg, key: cfg.claimKey }, "tools/call", { name: "list_claims", arguments: { ticket: claim.ticket, include_ended: true, limit: 1000 } }, 15_000); }
  catch (e) { return unchecked(`the claims made since could not be listed: ${scrubTokens(oneLine(String(e?.message ?? e))).slice(0, 200)}`); }
  let claims = result?.structuredContent?.claims;
  if (!Array.isArray(claims)) { try { claims = JSON.parse(textOfResult(result)).claims; } catch { claims = undefined; } }
  if (result?.isError || !Array.isArray(claims)) return unchecked(`list_claims gave no list to check: ${scrubTokens(oneLine(textOfResult(result))).slice(0, 200)}`);
  const mine = claims.find((c) => String(c?.id).toLowerCase() === claim.id);
  if (!mine) return unchecked(`list_claims for ${claim.ticket} doesn't list it`);
  if (mine.state !== "lapsed") return {};
  const lapsedAt = Date.parse(mine.expiresAt);
  const since = claims.filter((c) => String(c?.id).toLowerCase() !== claim.id && (Date.parse(c?.claimedAt) > lapsedAt || Date.parse(c?.renewedAt) > lapsedAt) && overlaps(c, mine));
  // Lapsed with nothing since: renewed, and the log says it had lapsed, as a brain since SMD-3654 says it (review pass 3: on an older brain it was a plain renewal).
  if (!since.length) return { quiet: quietLapse(mine.expiresAt) };
  // "not renewed" in the marker itself: the agent reads the file, not the log, to know it must renew after a carry-on (review pass 3).
  const said = markerSaid(scrubTokens(`CLAIMED_WHILE_LAPSED: not renewed${markerNote}; lapsed at ${mine.expiresAt}; since then ${since.map((c) => `${oneLine(String(c.holder ?? "?")).slice(0, 80)} claimed ${claim.ticket}${c.piece ? ` ${JSON.stringify(oneLine(String(c.piece)).slice(0, 100))}` : ""} at ${c.claimedAt}${c.renewedAt ? `, renewed at ${c.renewedAt}` : ""} (now ${c.state}, claim ${String(c.id).toLowerCase()})`).join("; ")}`));
  return { blocked: { code: "CLAIMED_WHILE_LAPSED", message: said }, line: `blocked: ${claimLabel(claim)} — ${said} (not renewed: another agent may have built part of the work; tell the user, and delete the .blocked.json beside its token file on their decision)` };
}

async function renewOne(b, path, claim, place = {}) {
  useStateRoot(b.root);
  // The hook owns the file it renews from: one a Write tool left at 644, or a
  // directory others can list, is closed first (review pass 1).
  const closed = [];
  if (process.platform !== "win32") {
    if (closeUp(dirname(path), 0o700, fsConstants.O_DIRECTORY)) closed.push("its directory was open to others: now mode 700");
    if (closeUp(path, 0o600, 0, claim)) closed.push("its token file was readable by others: now mode 600");
  }
  const known = readClaimState(claim.id).expiresAt;
  let o, check;
  if (typeof known === "string" && Date.parse(known) < Date.now()) {
    check = await lapseCheck(b.cfg, claim, known);
    if (check.blocked || check.keep) o = check.blocked ? { blocked: check.blocked, line: check.line } : { keep: true, line: check.keep };
    else o = await renewClaim(b.cfg, claim, place);
  } else o = await renewClaim(b.cfg, claim, place);
  // A lapse the registry's refusal reported (SMD-3807) is checked now, as one the record knew is: list_claims needs no
  // agent id, so a claim made on its work since is marked while the registry is still away (review pass 1: a next
  // renewal up to an hour off let a push go first).
  if (o.lapsedAt && !check) {
    // Waiting on an operator, the marker says so too, ahead of its cut: the user must hear it whatever they decide (review passes 2 and 3).
    check = await lapseCheck(b.cfg, claim, o.lapsedAt, o.cause === "registry_away" ? "" : ` (and the agent registry cannot give the claim key's agent id until an operator acts, ${o.cause}: tell the user that too)`);
    if (check.blocked) o = { blocked: check.blocked, line: check.line, lapsedAt: o.lapsedAt };
    else if (check.keep) o.line += `; the claims made since were not checked (${check.reason}), and the hook renews it only once they are`;
  }
  if (check && !check.blocked && !check.keep) {
    // The lapse time once: the refusal's line already gives it (review pass 4).
    if (check.note) o.line += o.lapsedAt ? " (its token file names no ticket, so the claims made since were not checked)" : check.note;
    if (check.quiet && o.ok && !o.blocked && !o.line.includes(QUIET_LAPSE_HEAD)) o.line += check.quiet;
    if (check.quiet && o.lapsedAt) o.line += "; no other claim was made or renewed on its work since, and each renewal checks again";
  }
  if (o.blocked) o.line += ownPieceNote(o.whole ?? o.blocked.message, dirname(dirname(path)), claim.id);
  // An ended claim's stamp goes with its file; one whose file could not be
  // ended keeps a stamp, or every event would ask again (review pass 1).
  if (o.ended && endClaimFile(path, claim, o.ended)) { try { unlinkSync(claimStatePath(claim.id)); } catch { /* none */ } }
  else {
    if (o.ended) o.line += " (its token file could not be ended now; the next run tries again)"; // the line said "ended" while the file stayed (review pass 5)
    if (o.blocked && !writeMarker(path, claim, "blocked", o.blocked)) o.line += " (the marker could not be written)";
    // `due` (claim_changed): tried again in a minute (`retryAt`), not at every event (review pass 3: a fill refusing each
    // time would renew at each tool call) nor at each checkpoint (review pass 6: a back-dated `at` read as due at once),
    // and no last landed renewal on record, so no prompt stamps the claim until one lands. Any other outcome clears it.
    writeClaimState(claim.id, { ...readClaimState(claim.id), at: Date.now(), retryAt: o.due ? Date.now() + CHECKPOINT_RENEW_MS : undefined, ...(o.due ? { ok: undefined, ...(o.expiresAt ? { expiresAt: o.expiresAt } : {}) } : {}), ...(o.ok ? { ok: Date.now(), expiresAt: o.expiresAt } : o.lapsedAt ? { expiresAt: o.lapsedAt } : {}), last: o.line });
  }
  if (closed.length) o.line += ` (${closed.join("; ")})`;
  log(`claims: ${o.line}`);
  return o;
}

/**
 * The claims hook's look at the agent's own claim calls (review pass 5,
 * against a real server): a `renew_claim`, or a `claim_work` with a token,
 * through a connector whose name a token file in the worktree gives as its
 * `server`, found by the token the call carried. Answered `WORK_CLAIMED`, the
 * claim gets its `<id>.blocked.json`, as the hook's own renewal would give it
 * — else the agent's next renewal, once the covering claim ends, revives it
 * silently. Renewed, the hook records the new expiry, so its own record never
 * reads a lapse the agent's renewal prevented. Refused CLAIM_UNATTRIBUTED
 * saying it had lapsed, the hook records the lapse and makes the claim due, so
 * the renewal after this checks the claims made since (SMD-3807). Nothing is
 * sent to a brain here. A refusal is an MCP error result, which Claude Code
 * hands to PostToolUseFailure: its `error` is the reply's text, and there is
 * no `tool_response` (SMD-3874, probed on the canary). A success reaches
 * PostToolUse, its `tool_response` the reply's text as a string, never its
 * structuredContent: the facts are read where another harness hands them over.
 */
function noteAgentClaimCall(hook, brains) {
  const event = String(hook.hook_event_name ?? "");
  if (event !== "PostToolUse" && event !== "PostToolUseFailure") return;
  const m = /^mcp__([A-Za-z0-9_-]+)__(renew_claim|claim_work|set_claim_waiting)$/.exec(String(hook.tool_name ?? ""));
  const token = String(hook.tool_input?.token ?? "").toLowerCase();
  if (!m || !CLAIM_TOKEN_RE.test(token)) return;
  const root = worktreeRoot(hook.cwd);
  if (!root) return;
  const f = claimFiles(root).find((x) => x.claim && x.claim.token === token && x.claim.server === m[1]);
  if (!f) return;
  const brain = brains.find((x) => x.cfg.connector === f.claim.server) ?? brains[0];
  useStateRoot(brain.root);
  // What the call answered: a failure's is its `error`, a string in Claude Code; any other shape, or none with the
  // answer left in tool_response, is read as a result is, its words and its facts alike (review passes 1 and 2).
  const answer = event === "PostToolUseFailure" ? hook.error ?? hook.tool_response : hook.tool_response;
  const text = event === "PostToolUseFailure" && typeof answer === "string" ? answer : resultText(answer);
  // The agent's own stamp (SMD-4596), landed on this claim: `work` is what the hook's next prompt would say, so that
  // one waits its interval; `maintainer` is the agent handing back, so the next prompt stamps `work` at once, and a
  // stamp of the hook's chosen before it is not sent after it. A refused stamp changed nothing, and is not read.
  if (m[2] === "set_claim_waiting") {
    const facts = resultFacts(answer);
    const landed = new RegExp(`^(?:Stamped claim|Unchanged: your last stamp on claim) (${UUID}) `, "i").exec(text)?.[1] ?? (facts?.outcome === "stamped" || facts?.outcome === "unchanged" ? facts.claim?.id : undefined);
    if (event !== "PostToolUse" || String(landed ?? "").toLowerCase() !== f.claim.id || String(hook.tool_input?.id ?? "").toLowerCase() !== f.claim.id) return;
    const { stampDone: _was, ...st } = readClaimState(f.claim.id);
    if (hook.tool_input?.state === "work") writeClaimState(f.claim.id, { ...st, stampDone: Date.now() });
    else if (hook.tool_input?.state === "maintainer") writeClaimState(f.claim.id, { ...st, stampAt: 0, stampSeen: Date.now() });
    return;
  }
  // The first `until … (claim <id>).`, not the last: a piece named later in the reply is another key's words (review pass 1).
  const renewed = new RegExp(`^Renewed your claim on .*? until (\\S+) \\(claim (${UUID})\\)\\.`, "i").exec(text);
  if (renewed && renewed[2].toLowerCase() === f.claim.id) {
    const until = isTime(renewed[1]) ? renewed[1] : undefined; // a time, or none (review pass 3)
    // Renewed, then the claim ended or changed hands before its place was recorded (claim_changed, read off the facts or
    // the server's words): no landed renewal recorded, and due at once with any pending retry (`retryAt`) cleared, so
    // this run's own renewal finds where it stands and ends the file if it ended (SMD-5193 PR 2 review passes 2 and 8).
    if (resultFacts(answer)?.placeUnrecorded === "claim_changed" || CLAIM_CHANGED_RE.test(text)) {
      const line = `the agent's own ${m[2]} renewed ${claimLabel(f.claim)}, then the brain said it ended or changed hands before its place was recorded (claim_changed); made due, so the hook's renewal finds where it stands`;
      writeClaimState(f.claim.id, { ...readClaimState(f.claim.id), at: 0, retryAt: undefined, ok: undefined, ...(until ? { expiresAt: until } : {}), last: line });
      log(`claims: ${line}`);
      // A revival with claims made on its work meanwhile is marked too, as below (review pass 3: the warning was lost).
      if (REVIVED_COVERED_RE.test(text) && !existsSync(markerPath(f.path, "blocked"))) {
        const said = markerSaid(`CLAIMED_WHILE_LAPSED: ${scrubTokens(oneLine(text))}`);
        const wrote = writeMarker(f.path, f.claim, "blocked", { code: "CLAIMED_WHILE_LAPSED", message: said });
        log(`claims: blocked: ${claimLabel(f.claim)} — the agent's own ${m[2]} revived it: ${said}${wrote ? "" : " (the marker could not be written)"}`);
      }
      return;
    }
    // A landed renewal ends a pending claim_changed retry (`retryAt`), as the hook's own does (review pass 11).
    writeClaimState(f.claim.id, { ...readClaimState(f.claim.id), at: Date.now(), ok: Date.now(), retryAt: undefined, expiresAt: until, last: `the agent renewed ${claimLabel(f.claim)}${until ? ` until ${until}` : ""}` });
    // A renewal that revived a lapsed claim after claims were made or renewed on its work meanwhile, or couldn't read them or the lapse (the server says so since SMD-3654): marked as a covered claim is.
    if (REVIVED_COVERED_RE.test(text) && !existsSync(markerPath(f.path, "blocked"))) {
      const said = markerSaid(`CLAIMED_WHILE_LAPSED: ${scrubTokens(oneLine(text))}`);
      const wrote = writeMarker(f.path, f.claim, "blocked", { code: "CLAIMED_WHILE_LAPSED", message: said });
      log(`claims: blocked: ${claimLabel(f.claim)} — the agent's own ${m[2]} revived it: ${said}${wrote ? "" : " (the marker could not be written)"}`);
    }
    return;
  }
  // CLAIM_UNATTRIBUTED on its own lapsed claim (SMD-3807): the lapse recorded, and the claim made due, so this run's
  // renewal checks the claims made since at once, as the hook's own renewal does (review pass 1).
  const lapsedAt = unattributedLapse(resultFacts(answer), text, f.claim.id);
  if (lapsedAt) {
    const line = `the agent's own ${m[2]} met CLAIM_UNATTRIBUTED: ${claimLabel(f.claim)} had lapsed at ${lapsedAt}; ${f.claim.ticket ? "made due, so the hook's renewal checks the claims made or renewed on its work since" : "its token file names no ticket, so the claims made since are not checked"}`;
    writeClaimState(f.claim.id, { ...readClaimState(f.claim.id), at: 0, expiresAt: lapsedAt, last: line });
    log(`claims: ${line}`);
    return;
  }
  // One claim in the way or several: render.ts says "a live claim" or "N live claims" (review pass 3: several went
  // unmarked). Only a call on the token file's own work — renew_claim of its id, or claim_work of its ticket and piece
  // — marks it: a claim_work for other work carrying the token met a claim of its own, not this one's end (review pass 4).
  // The ticket and piece cleaned as 115's ob1_work_claim_text cleans them (review pass 5: inner spaces and zero-width
  // marks read as other work); a token file naming no ticket is taken as this work, the side that marks.
  const input = hook.tool_input ?? {};
  const itsWork = m[2] === "renew_claim"
    ? String(input.id ?? "").toLowerCase() === f.claim.id
    : (!f.claim.ticket || cleanWork(input.ticket) === cleanWork(f.claim.ticket)) && cleanWork(input.piece) === cleanWork(f.claim.piece);
  if (itsWork && /\bis covered by (?:a live claim|\d+ live claims)\b/.test(text) && !existsSync(markerPath(f.path, "blocked"))) {
    const said = markerSaid(`WORK_CLAIMED: ${scrubTokens(oneLine(text))}`);
    const wrote = writeMarker(f.path, f.claim, "blocked", { code: "WORK_CLAIMED", message: said });
    log(`claims: blocked: ${claimLabel(f.claim)} — the agent's own ${m[2]} met ${said}${wrote ? "" : " (the marker could not be written)"}${ownPieceNote(text, root, f.claim.id)}`);
  }
}

/**
 * Renew the claims whose tokens the worktree holding `cwd` keeps: those due —
 * a quarter lease since the last attempt, or, with `force` (a checkpoint), a
 * minute — or, with `now` (a run by hand, the hook's child), every claim, or
 * the claims `only` names by id. Each is stamped before its call, so a run
 * that starts after the stamp finds it not due. A claim with a
 * `<id>.blocked.json` beside it waits until the agent deletes it (review pass
 * 4). A file that cannot be renewed (unreadable, no brain for it, blocked) is
 * logged under `force` or `now` alone: a quiet hook on every tool would log it
 * every time. With `detach` the calls go to a child, told the claims by id (an
 * id is no secret, a path might be), as the capture's do. Returns the outcomes.
 *
 * With `stamp` (a prompt, under the claims hook), the worktree's ONE
 * stampable claim is stamped `work` too (SMD-4596), when stampDue passes it,
 * before the renewals, so the stamp lands soon after the prompt. With several
 * stampable claims none is stamped: a prompt does not say which it is about,
 * and the log says so once (noteSeveral). `stampOnly` is the child's form,
 * the id its parent chose. A stamp has `stampBudgetMs` to be answered in. A
 * stamp is in no outcome: its fate is the log's, and it changes no exit code.
 *
 * Each renewal passes the claim's place (placeOf, SMD-5193): the worktree's
 * name, `session`, the harness's session id, where the caller gives one, and
 * the branch only where the worktree holds that one claim and the branch
 * reads as its own (below). A detached child that renews is told the session
 * as `--session`.
 */
export async function renewClaims(cwd, brains, { force = false, now: atOnce = false, detach = false, only, stamp = false, stampOnly, stampBudgetMs = STAMP_BUDGET_MS, session } = {}) {
  const root = worktreeRoot(cwd);
  if (!root) return [];
  // The session's id, for the place a renewal passes (SMD-5193): the child is told it, since it has no hook input of its own.
  const sessionArg = sessionIdOk(session) ? session : undefined;
  const now = Date.now();
  const work = [], stamps = [], live = [], outcomes = [];
  const skip = (line) => { outcomes.push({ skipped: true, line }); if (force || atOnce) { useStateRoot(brains[0].root); log(`claims: ${line}`); } };
  const files = claimFiles(root);
  // An id asked for by hand that no file holds is said, not passed over (review pass 3).
  for (const id of only ?? []) if (!files.some((f) => (f.claim?.id ?? f.id) === id)) skip(`skipped claim ${id}: no token file for it in ${join(root, CLAIMS_DIRNAME)}`);
  for (const f of files) {
    const renewIt = !only || only.includes(f.claim?.id ?? f.id);
    const stampIt = stampOnly ? stampOnly.includes(f.claim?.id ?? f.id) : stamp;
    if (!renewIt && !stampIt) continue;
    // What is said of a claim not renewed is the renewal's to say: a stamp passes it over in silence.
    if (f.bad) { if (renewIt) skip(`skipped ${f.path}: ${f.bad}`); continue; }
    if (existsSync(markerPath(f.path, "blocked"))) { if (renewIt) skip(`blocked: ${claimLabel(f.claim)} — another claim covered its work; delete ${basename(markerPath(f.path, "blocked"))} once the user has decided, and renewals resume`); continue; }
    const { brain, skip: why } = brainForClaim(f.claim, brains);
    if (!brain) { if (renewIt) skip(`skipped ${claimLabel(f.claim)}: ${why}`); continue; }
    useStateRoot(brain.root);
    const st = readClaimState(f.claim.id);
    let next = st;
    // The child sends what its parent chose and stamped; a run of its own counts the claims it could stamp, and chooses below.
    if (stampIt && stampOnly && stampStill(f, st, now)) stamps.push({ brain, f });
    if (stampIt && !stampOnly && stampable(f, st, now)) live.push({ brain, f });
    // A claim_changed retry (`retryAt`) holds the claim back until it passes, checkpoint or not, and is due then.
    const retrying = Number.isFinite(st.retryAt) && st.retryAt > now;
    if (renewIt && (atOnce || (!retrying && (Number.isFinite(st.retryAt) || now - (st.at ?? 0) >= (force ? CHECKPOINT_RENEW_MS : renewEveryMs(f.claim.lease ?? DEFAULT_LEASE_S)))))) {
      // The retry time goes with the stamp: one left past would make the claim due again for a run that starts after
      // this one, and at every event if this one dies before its renewal is recorded (review pass 8).
      next = { ...next, at: now, retryAt: undefined };
      work.push({ brain, f });
    }
    // Read again at the write: a detached child of an earlier event may have written since (its `firstBranch`, review pass 12).
    if (next !== st) writeClaimState(f.claim.id, { ...readClaimState(f.claim.id), at: now, retryAt: undefined });
  }
  // A prompt's own choice: the one live claim, if it is due, stamped as an attempt before its call. Several: none, said once.
  if (stamp && !stampOnly) {
    useStateRoot(brains[0].root);
    if (live.length > 1) noteSeveral(root, live.length, now);
    else forgetSeveral(root);
    if (live.length === 1) {
      const { brain, f } = live[0];
      useStateRoot(brain.root);
      const st = readClaimState(f.claim.id);
      if (stampDue(st, now)) { writeClaimState(f.claim.id, { ...st, stampAt: now }); stamps.push(live[0]); }
    }
  }
  if (!work.length && !stamps.length) return outcomes;
  if (detach) {
    useStateRoot((work[0] ?? stamps[0]).brain.root);
    ensureDirs();
    const fd = openSync(LOG_PATH(), "a", 0o600);
    // --from-hook: the child's stdout is the log, so it prints nothing there; a run by hand always prints (review pass 4).
    const child = spawn(process.execPath, [SELF, "--renew-claims", "--from-hook", "--cwd", root, ...work.flatMap((w) => ["--claim", w.f.claim.id]), ...stamps.flatMap((w) => ["--stamp", w.f.claim.id]), ...(work.length && sessionArg ? ["--session", sessionArg] : [])], { detached: true, stdio: ["ignore", fd, fd], env: { ...process.env } });
    child.unref();
    closeSync(fd);
    return [...outcomes, { detached: child.pid }];
  }
  // The stamp first: one that waited behind a slow renewal could land after the agent's own.
  for (const { brain, f } of stamps) {
    try { await stampOne(brain, f, stampBudgetMs); } catch (e) { useStateRoot(brain.root); log(`claims: stamp dropped: ${claimLabel(f.claim)} — ${scrubTokens(oneLine(String(e?.message ?? e))).slice(0, 200)}`); }
  }
  const place = placeOf(root, sessionArg);
  // The branch checked out names a claim's own branch only where the worktree holds that claim alone: in a stack of
  // pull requests it is one claim's, and sending it with the others' renewals would record it on every claim, so a
  // merged piece's claim would point a stale check at the open piece's PR (review pass 4). The worktree and session
  // hold for every claim there.
  // Counted among the claims the hook renews here: a token file held back by its .blocked.json, or for a brain with no
  // claim key, is no second claim in work (review pass 6).
  const held = files.filter((f) => f.claim && !existsSync(markerPath(f.path, "blocked")) && brainForClaim(f.claim, brains).brain);
  // And only where it names that claim's ticket (review pass 5): a worktree switched to `main`, or to a scratch branch,
  // would otherwise replace the branch the agent claimed with. A branch that names no ticket is left to the agent's own.
  // And only once the branch differs from the first one read for the claim here (`firstBranch`, review passes 9, 10
  // and 11): an agent claims a stack's next piece and writes its token before it checks the piece's branch out,
  // perhaps a night before, so the branch checked out then is the merged piece's, which names the same ticket. A branch
  // checked out since is the claim's own; the first one is left to the agent, which passes its own when it claims.
  let sendBranch = false;
  // Read and recorded only by a run that renews: a run that only stamps (a prompt's) is no renewal, and moving
  // `lastBranch` there made "two renewals in a row" two runs, one a stamp (tidy read).
  if (held.length === 1 && work.length) {
    const own = held[0];
    useStateRoot(brainForClaim(own.claim, brains).brain.root);
    const st = readClaimState(own.claim.id);
    // Recorded only once a branch can be read (review pass 11): a first renewal on a detached HEAD, mid-rebase, recorded
    // "none", and the merged piece's branch, checked out again after, then differed from it and was sent.
    // And sent only once it was read at the run before too (`lastBranch`, review pass 12): a look at the merged piece's
    // branch for a minute, met by one renewal, would otherwise be recorded as the open claim's.
    const read = place.branch ?? null;
    const firstKnown = typeof st.firstBranch === "string";
    sendBranch = firstKnown && branchNamesTicket(read, own.claim.ticket) && read !== st.firstBranch && st.lastBranch === read;
    if (!firstKnown && read) writeClaimState(own.claim.id, { ...st, firstBranch: read, lastBranch: read });
    else if (st.lastBranch !== read) writeClaimState(own.claim.id, { ...st, lastBranch: read });
  }
  if (!sendBranch) delete place.branch;
  for (const { brain, f } of work) outcomes.push(await renewOne(brain, f.path, f.claim, place));
  return outcomes;
}

/**
 * --check's lines for a brain's claim key: claims off (a key file it can't
 * read, an empty key), a key that renews nothing (no connector), a key file
 * others can read, one OB1_BRAIN_URL leaves unused, and that the key can renew
 * — naming where the key came from and its connector (review pass 4) — and
 * whether the brain takes a prompt's stamp (SMD-4596). Returns the exit code.
 */
async function checkClaims(brain, tag) {
  const cfg = brain.cfg;
  if (cfg.claimKeyIgnored) console.error(`${tag}warning: OB1_BRAIN_URL is set, so the claim key in ${CONFIG_PATH} is not used — the variable's brain renews no claims`);
  if (cfg.claimKeyError) { console.error(`session-capture: ${tag}claims are off: ${cfg.claimKeyError}`); return 1; }
  if (!cfg.claimKey) return 0;
  if (!cfg.connector) { console.error(`session-capture: ${tag}the claim key renews nothing: this brain has no "connector" — set it to the MCP server your agents claim through (open-brain), the "server" their token files name`); return 1; }
  if (cfg.claimKeyFile && process.platform !== "win32") {
    try { if (statSync(cfg.claimKeyFile).mode & 0o077) console.error(`${tag}warning: ${cfg.claimKeyFile} (the claim key) is readable by others — chmod 600 it`); } catch { /* read at load; gone since */ }
  }
  let names;
  try { names = ((await rpc({ ...cfg, key: cfg.claimKey }, "tools/list", {}, 15_000)).tools ?? []).map((t) => t.name); } catch (e) { console.error(`session-capture: ${tag}the claim key: ${shownUrl(cfg.url)} did not answer tools/list — ${e.message}`); return 1; }
  if (!names.includes("renew_claim")) { console.error(`session-capture: ${tag}the claim key cannot call renew_claim — ${names.includes("list_claims") || names.includes("capture_thought") ? "give claim_key the write key your agents claim with" : "this brain's server is from before SMD-3598: upgrade it"}`); return 1; }
  // Whether a prompt's stamp will land (SMD-4596): said either way, since a brain from before the tool is no fault.
  const stamps = names.includes("set_claim_waiting")
    ? "With the claims hook pasted, a prompt also stamps a worktree's one live claim in work (set_claim_waiting); with several live claims in one worktree it stamps none, and the agent stamps each."
    : "This brain has no set_claim_waiting (it is from before SMD-4596), so a prompt stamps nothing yet: stamps begin by themselves once it has the tool.";
  console.log(`${tag}claim key (${cfg.claimKeySource}): ok for connector ${cfg.connector} — it can renew claims. ${stamps} The claims renewed are those whose tokens a session's worktree keeps in ${CLAIMS_DIRNAME}/ with "server": "${cfg.connector}"; the key must be the very key the agent claims with (its connector's own: a server takes one key per name)`);
  return 0;
}

export { UUID_ONLY_RE, checkClaims, noteAgentClaimCall, scrubTokens };
