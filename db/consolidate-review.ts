/**
 * consolidate-review.ts — consolidate.ts's review and status half (SMD-4313).
 * The review is --list, --parts, --accept, --reject, --rejudge (a request,
 * which decides nothing), --accept-part, --reject-part and --stale (review).
 * The status is --status and --dry-run (printStatus). The module also holds
 * the reads and lines they share with the run (the claim counts, the review
 * queue, the relations standing, the stale proposals and settled parts the
 * run pools again, the judge calls 079 saves), the selections a listing
 * pages by, and --status's pending-by-pass line.
 *
 * It moved out of consolidate.ts so that the operator's verbs and the run's
 * loop no longer share one closure. The run calls part of it too:
 * - at each pass: the counts, the "before" line, the re-pooling of the stale
 *   proposals and, in decide mode, of the settled parts that wait;
 * - at its start, at each poll and when a relation's write is refused:
 *   whether this role may store relations (relationsOff), and at the start
 *   whether 084's door exists (has084);
 * - whenever it asks whether it reads the parts: partsStore;
 * - for a thought in hand: what it reads of a stale proposal's pair and why
 *   such a pair is no candidate (STALE_PAIR_TERMS_SQL, notCandidateWhy), and
 *   the judge calls 079 saves (ticketCallsSaved);
 * - at its start: whether 079's exclusion is the candidate rule's (candidateRuleHas079);
 * - at each pass's end: the counts again;
 * - in its summary: the "after" line and the queue.
 * consolidate.ts's reviewProblem checks a cursor against the selections
 * defined here.
 *
 * A function that reads the run takes the run's ReviewContext. consolidateWith
 * builds it once the pass key, the decide tier and the listing's options are
 * read. Its leavesParts is consolidateWith's own, so the memo of the parts
 * store stays with the run. Anything else a function reads comes as an
 * argument: what a verb was asked, the reviewer the start resolved, the run's
 * check of the caller's signal, the start's read of 079, the thoughts the run
 * asks about, and the state the run changes as it goes (whether 102 is
 * applied, whether relations are stored), passed as it stands at each call.
 * No function keeps state between calls, and importing the module does
 * nothing.
 *
 * The server image copies it beside consolidate.ts: .dockerignore lets it in
 * and server-portable/Dockerfile copies it. db/test-coordinator.ts checks
 * both against the passes' import graph.
 */

import type { EmbedConfig } from "../server-portable/embed.ts";
import type { SQL } from "bun";
import { isDecideKey, pairHoldsPartSql, PARTS_LISTING_HINT, PARTS_STORE_SQL, type PartsStoreRow, PARTS_UNREAD, partsClaimsFor, partsStanding, partsToPoolSql, repooled, staleToPoolSql, type PartsStanding } from "../server-portable/consolidate-decide.ts";
import { type JevConfig } from "../server-portable/jev.ts";
import { staleStandings, staleStandingsText, staleStandingText, PASS_SETTLED_PREFIX, STALE_STANDING_ROWS_SQL, STALE_WHY, type StaleStandingRow } from "../server-portable/consolidate.ts";
import { actorPayload, isoDay, normaliseProposal, timeCastFailed, withWriters, WRITERS_MISSING, type ProposalSide } from "../server-portable/store.ts";
import { listedReviewer, reviewersOf, reviewProposal } from "../server-portable/proposal-review.ts";
import { PART_REVIEW_MISSING, reviewPart } from "../server-portable/part-review.ts";
import { judgeKeyText, selectableKey } from "../server-portable/pass-key.ts";
import { parsePartsCursor, parseProposalCursor, partsCursor, proposalCursor, type PartSelection, type PartSelectionWord, type ProposalSelection } from "../server-portable/core/list-cursor.ts";
import { listParts, PART_STATUSES, PARTS_LISTING_MISSING, type PartStatus } from "../server-portable/part-listing.ts";
import { isoTime } from "../server-portable/core/since.ts";
import { ingestedNotice, lapsesLine, NO_AGENT_CAUSE, partBlock, partsCount, partWriterWhy, reviewerText, PARTS_ARE, PARTS_WAIT_KEY, partWaits, PROPOSAL_TEXT_MAX, proposalReasonLabel, proposalVerdictWords, proposalWriterLine, sideName, snipText, standingFlags, standingFlagText, stoodSide, supersededLine, walkCappedLine, writerFlagAdvice, writerFlagsText, REVIEWERS_UNREAD, WRITERS_UNREAD, type StandingFlag } from "../server-portable/render.ts";
import { describeHolder, leaseHolders } from "./lease.ts";
import { type Writer } from "./cli.ts";
import { printFailures } from "./claim-loop.ts";

/**
 * A --parts page's selection: its status word (`all` for --parts all) and its --key. What --parts lists is one status
 * of 151's four, or all: list-cursor.ts's PART_SELECTION_WORDS, the one list (review pass 3).
 */
export const partsSelection = (parts: PartSelectionWord, key: string | undefined): PartSelection =>
  ({ list: "parts", status: parts, judgeKey: key ?? null });
/** The flags that list a parts selection, as selectionFlags gives a proposals listing's. */
export const partsFlags = (sel: PartSelection): string => `--parts ${sel.status}${sel.judgeKey === null ? "" : ` --key ${sel.judgeKey}`}`;
/** A --list page's selection (SMD-3249): its status word (`all` for --list all), no lineage filter, its --key. */
export const cliSelection = (list: string, key: string | undefined): ProposalSelection =>
  ({ status: list as ProposalSelection["status"], lineage: null, judgeKey: key ?? null });

/** The flags that list a selection — what a next page line prints beside the cursor, and a refused --after names. */
export function selectionFlags(sel: ProposalSelection): string {
  return `--list ${sel.status}${sel.judgeKey === null ? "" : ` --key ${sel.judgeKey}`}`;
}

/**
 * What a capped --list page says of the rows past it (SMD-3248, SMD-3249). Any one-status page goes on with --after
 * and the cursor printed below it (110). Unselected, --status counts them all. Under --key, --status counts the
 * pending by pass, not this selection's rows, and a pending page also drains as it is decided — a decided row leaves
 * `pending`, so listing again shows the next. A lineage page is two listings (pending, then stale) and takes no
 * cursor. `status` is printList's: undefined for --list all; `key` is --key's, named in a lineage page's tool hint.
 */
export function capNote(status: string | undefined, key: string | undefined): string {
  // SMD-3249: any one-status page goes on with --after; under --key a pending page also drains as it is decided.
  // Review pass 1: --list pending or stale pages every pair, not the lineage ones — the tool's `lineage: true` pages
  // those; review pass 3: under --key, that pass's alone.
  if (status === "lineage") return `the rest are not listed — reject these and list again, or page them with the list_supersession_proposals tool (status: pending, then stale, each with lineage: true${key === undefined ? "" : `, judge_key: ${key}`} and after: its cursor)`;
  if (key === undefined) return "--after <the cursor below> lists the next page; --status counts them all";
  return status === "pending" ? "decide these and list again for the rest, or --after <the cursor below> for the next page; --status counts each pass's pending" : "--after <the cursor below> lists the next page";
}

/**
 * --status's pending-by-pass line (SMD-3248): ten passes at most, most first,
 * the rest counted. A key is anyone's to record (029's door takes any non-empty
 * text): one --key cannot take is shown escaped and said so, unfiltered --list
 * its only listing (review passes 2–4).
 */
export function pendingByPassLine(byPass: { judge_key: string; n: number }[]): string {
  const shown = byPass.slice(0, 10), rest = byPass.slice(10);
  const one = (b: { judge_key: string; n: number }) => `${b.n} judged by ${judgeKeyText(b.judge_key)}${selectableKey(b.judge_key) ? "" : " (not a key --key takes; listed by --list alone)"}`;
  return `  pending by pass: ${shown.map(one).join(", ")}${rest.length ? `, and ${rest.length} more pass(es) with ${rest.reduce((a, b) => a + b.n, 0)} pending` : ""} — --list --key <key> lists one pass's`;
}

/**
 * What the review and status half reads of a run. consolidateWith builds it
 * once, and nothing changes it after. `job` is the pass key. `jev` is the
 * decide tier: null in judge mode, and for a review, which resolves none.
 * `key`, `after` and `partsAfter` are the listing's --key and --after
 * cursors. `k`, `minSim` and `minConfidence` are the pass's --k, --min-sim
 * and --min-confidence. `leavesParts` is consolidateWith's own and keeps its
 * memo of the parts store.
 */
export type ReviewContext = {
  sql: SQL;
  job: string;
  out: Writer["out"];
  err: Writer["err"];
  cfg: EmbedConfig;
  jev: JevConfig | null;
  key: string | undefined;
  after: ProposalCursorParsed | undefined;
  partsAfter: PartsCursorParsed | undefined;
  k: number;
  minSim: number;
  minConfidence: number;
  leavesParts: () => Promise<boolean>;
};
/** A --list page's cursor, parsed (parseProposalCursor's answer). */
type ProposalCursorParsed = NonNullable<ReturnType<typeof parseProposalCursor>>;
/** A --parts page's cursor, parsed (parsePartsCursor's answer). */
type PartsCursorParsed = NonNullable<ReturnType<typeof parsePartsCursor>>;

/**
 * 067: the stale rows' standings against the pools under THIS key, as --status prints them (server-portable/consolidate.ts
 * holds the one read, the rank and the words; db/rebuild.ts reads the same, keyless). A row on a pair this pass
 * leaves is marked so (leavesParts), with the decide-mode keys under which its thought's claim failed: it waits
 * for a decide-mode run, or for that claim's retry, whatever claim its thought holds here.
 */
export const readStaleStandings = async (ctx: ReviewContext) => {
  const { sql, job: JOB, leavesParts } = ctx;
  const rows = (await sql.unsafe(STALE_STANDING_ROWS_SQL)) as StaleStandingRow[];
  if (rows.length > 0 && (await leavesParts())) {
    const left = new Set(((await sql.unsafe(`
      SELECT p.id::text AS id FROM supersession_proposals p WHERE p.status = 'stale' AND ${pairHoldsPartSql("p")}`)) as { id: string }[]).map((r) => r.id));
    for (const r of rows) if (left.has(r.id)) r.left = (r.failed_keys ?? []).filter(isDecideKey);
  }
  return staleStandings(rows, JOB);
};
/** 070: --status's clause for the unreviewed rows standing on a lineage pair — the listing named, or the file it needs first (its own SQL reads on a brain at 068); the listing is 110's since SMD-3249 (109's, 070's before). */
export const lineageClause = (n: number, has110: boolean): string =>
  `${n} unreviewed standing on a lineage pair (${has110 ? "--list lineage shows them" : "apply migration 110 first — cd db && bun migrate.ts --url <url> — then --list lineage shows them"}; the reviewer rejects each — the pass never replaces a pending one)`;
export const staleClause = ({ job: JOB }: ReviewContext, st: ReturnType<typeof staleStandings>): string =>
  `${st.total} stale (${STALE_WHY}: ${staleStandingsText(st, JOB)}; the pass replaces one it proposes again and settles one it does not)`;

// A timestamptz as Bun's driver hands it over on these raw reads: a Date, the
// number ±Infinity for infinity, null — not the store's ISO string (SMD-1842).
export type Stamp = Date | number | string | null;
export type Listed = {
  id: string; status: string; verdict: string; confidence: string; reason: string | null; similarity: number | null;
  judge_key: string; judged_at: Stamp; reviewed_at: Stamp; review_note: string | null; superseding_id: string | null;
  older_id: string; older_content: string; older_created_at: Stamp; newer_id: string; newer_content: string; newer_created_at: Stamp;
  older_edited: boolean; newer_edited: boolean;
  /** 070 (SMD-2313): one side's derived_from names the other — a pair 066's candidate filter never proposes; a standing row is the reviewer's to reject. */
  lineage: boolean;
};
/** The reject a reviewer runs on a lineage pair, as --list prints it beside the row and preflight names it. */
export const rejectLineage = (id: string) => `--reject ${id} --note "lineage pair (066)"`;
/** 070: the row's lineage line — the reject while the row is the reviewer's, the repair once a pointer was written, the fact alone on a rejected row. */
export const lineageLine = (p: Listed) =>
  `     lineage pair: one side's derived_from names the other (a derivation and its input) — never proposed since 066${p.status === "pending" || p.status === "stale" ? `; reject it: ${rejectLineage(p.id)}` : p.status === "accepted" ? `; accepted while the derivation names its input — --reject ${p.id} clears the pointer (029)` : ""}`;
/**
 * SMD-2707: one side of a row — its text, the ID line, then who wrote it
 * (094) and what supersedes it, as the tool's reply prints them. An ingested
 * side's notice goes before its text, the text then behind a label of its
 * own (SMD-1724's rule).
 */
export const sideLines = (label: "newer" | "older", s: ProposalSide, at: Stamp) => {
  const notice = s.writer ? ingestedNotice({ trust: s.writer.trust }) : null;
  // The side's letter beside its name, as the tool's reply says it (sideName, SMD-5237): the reason names the
  // thoughts by the letters the judge was asked about.
  const head = `     ${sideName(label)} [${day(at)}]${s.edited ? " EDITED SINCE JUDGED" : ""}`;
  return `${notice ? `${head} ${notice}\n        text: ${snippet(s.content)}` : `${head} ${snippet(s.content)}`}\n        ID: ${s.id}` +
    (s.writer ? `\n        ${proposalWriterLine(s.writer)}` : "") +
    (s.supersededBy ? `\n        ${supersededLine(s.supersededBy)}` : "") +
    (s.lapses.length ? `\n        ${lapsesLine(s.lapses, s.id)}` : "") +
    (s.walkCapped ? `\n        ${walkCappedLine()}` : "");
};
/**
 * A row's reason and its two sides, as --list prints them under the row's head line (SMD-4849): the reason behind its
 * label (SMD-2533: so a reason reading `ID: <uuid>` starts no line of its own), then the newer side and the older.
 * The judge writes its reason after reading both thoughts and may repeat either, and the reason stands above both
 * sides, so where a side is outside text the label says so before the reason (render.ts's proposalReasonLabel, the
 * reply's and a settled part's words), each side's own notice staying on its line. `reason` is the row's, cleaned.
 */
export const pairLines = (reason: string, p: { older: ProposalSide; newer: ProposalSide }, at: { older: Stamp; newer: Stamp }): string[] => [
  ...(reason ? [`     ${proposalReasonLabel(p)}: ${reason}`] : []),
  sideLines("newer", p.newer, at.newer),
  sideLines("older", p.older, at.older),
];
/** SMD-2707: the row's WRITER line — the flags, and while the row is the reviewer's, the accept it takes (the reply's words). */
export const writerFlagLine = (status: string, flags: StandingFlag[], p: { older: ProposalSide; newer: ProposalSide }) =>
  `     writer: ${writerFlagsText(flags, p)}${status === "pending" || status === "stale" ? writerFlagAdvice(flags) : ""}`;
// Thought content, the judge's reason, a review note and entity names are
// untrusted; snipText (the MCP replies' cleaner) puts each on one line —
// every break a reader may take, NEL among them, a space — and strips what
// would move the cursor or rewrite the ID: line a reviewer is about to paste
// (SMD-2533).
export const snippet = (s: string, n = 160) => snipText(s, n);
// SMD-1803: the CLI twin of the server's proposal renderer. Through the store's
// canonical rule (isoDay), not new Date().toISOString(), which fabricated
// 1970-01-01 on a NULL created_at and THREW on an infinity-dated one, taking
// the whole listing down.
export const day = (d: Stamp) => isoDay(d) ?? "undated";
// A verdict in the replies' one table's words, the side in capitals, and one outside the store's three said to be a
// verdict this server does not know (SMD-4826: an else-chain here read any other word as the conflict with no direction).
export const verdictPhrase = (v: unknown) => proposalVerdictWords(v, true);

export const SHORT_OF_114 = "this brain is short of migration 114 (cd db && bun migrate.ts --url <url>)";
// SMD-2608: a decided row's reviewer is said by render.ts's reviewerText, the replies' sentence, in its form for a
// proposal (SMD-4825: this file held a copy of its own, older than the replies', so --list said "op-key (operator)"
// where --parts and the tool said "op-key, operator"; SMD-4446 PR 3a-1's review passes 5 and 6 had given the two the
// one reading of a name, nameShown, and nothing else).

export async function printList(ctx: ReviewContext, status: string | undefined, limit = 50): Promise<number> {
  const { sql, job: JOB, out, key: KEY, after: AFTER } = ctx;
  // 110's seven-argument form, always: 029, 070 or 109 re-applied by hand
  // lands its form beside 110's, and a call both forms take (under three
  // arguments beside 029's, four beside 070's, five beside 109's) is then
  // ambiguous (not unique) and fails; seven resolve (preflight's lineage
  // check names the leftover). --key selects one pass in the SQL, before the
  // cap (SMD-3248); --after starts past the cursor's row (SMD-3249). Each
  // read here names its columns, never `*`, as the store's do (SMD-3302).
  const listed = async (st: string | null, lineage: boolean | null) =>
    (await sql`SELECT id, status, verdict, confidence, reason, similarity, judge_key, judged_at, reviewed_at, review_note, superseding_id,
                      older_id, older_content, older_created_at, newer_id, newer_content, newer_created_at, older_edited, newer_edited,
                      lineage, page_key, remaining
                 FROM list_supersession_proposals(${st}::text, ${limit}::int, ${lineage}::boolean, ${KEY ?? null}::text,
                                                  ${AFTER?.confidence ?? null}::numeric, ${AFTER?.judgedAt ?? null}::timestamptz, ${AFTER?.id ?? null}::uuid)`) as Listed[];
  // --list lineage: the unreviewed rows standing on a lineage pair — the
  // reviewer's alone (a pending row holds its pair, 066 never re-finds it;
  // a stale one waits for the pass's settle, 067) — pending first, then
  // stale, each most confident first.
  const lineageMode = status === "lineage";
  // An --after time Postgres cannot read was refused before any decision (review pass 2).
  const listedRows = lineageMode ? [...await listed("pending", true), ...await listed("stale", true)] : await listed(status ?? null, null);
  // 094 (SMD-2707): each side's writer, its superseder, what an accept
  // would lapse, and whether one agent captured both, by the page's ids —
  // none on a brain short of 094, said once; a row the read did not return
  // is a proposal gone in between, dropped (review pass 4).
  let writers: Record<string, unknown>[] = [];
  let read = false;
  if (listedRows.length) {
    try {
      writers = (await sql`SELECT id, older_actor_name, older_actor_kind, older_trust, older_capture_only, older_superseded_by, older_lapses, older_takes,
                                  newer_actor_name, newer_actor_kind, newer_trust, newer_capture_only, newer_superseded_by, newer_lapses, newer_takes,
                                  same_capturer
                             FROM list_proposal_writers(${sql.array(listedRows.map((p) => p.id), "UUID")}::uuid[])`) as Record<string, unknown>[];
      read = true;
    } catch (e) {
      if (!WRITERS_MISSING.test((e as Error).message)) throw e;
    }
  }
  const writerIds = new Set(writers.map((w) => String(w.id)));
  const rows = read ? listedRows.filter((p) => writerIds.has(p.id)) : listedRows;
  // SMD-3248: the pass selected is said with the rest of the selection.
  // Review pass 1: a page after a cursor says so — its rows are not the selection's first.
  const what = (lineageMode ? "unreviewed proposals standing on a lineage pair" : `${status ? `${status} ` : ""}proposals`) + (KEY === undefined ? "" : ` judged by ${KEY}`) + (AFTER ? " past the cursor" : "");
  // A list that hits its cap says so: --status counts every row (definitions
  // probe, second review pass: 61 rows, 50 printed, the header counted 50).
  // Read off the listing as it came back: a row dropped since is no sign
  // the queue ended (review pass 5).
  const hit = (st: string) => listedRows.filter((r) => r.status === st).length === limit;
  // 110 (SMD-3249): a one-status page knows whether more follow — the listing's remaining, counted before the cap,
  // beyond the rows it gave — and where the next page starts, its last row's page_key: the selection's flags and the
  // cursor, the line to run (review pass 1: the cursor alone, and a page listed with other flags started mid-way).
  const remaining = listedRows.length ? Number((listedRows[0] as unknown as { remaining: unknown }).remaining) : 0;
  const capped = lineageMode ? hit("pending") || hit("stale") : remaining > listedRows.length;
  const lastKey = !lineageMode && capped ? JSON.parse(String((listedRows[listedRows.length - 1] as unknown as { page_key: unknown }).page_key)) as string[] : null;
  const sel = lastKey ? cliSelection(status ?? "all", KEY) : null;
  const nextPage = lastKey && sel ? `  next page: ${selectionFlags(sel)} --after ${proposalCursor(sel, lastKey[0], lastKey[1], lastKey[2])}` : null;
  if (rows.length === 0) {
    // Review pass 1: past a cursor, none is the listing's end, not an empty queue; and a page whose rows all went
    // before the writers' read still prints the line past them.
    out(nextPage ? `  no ${what} on this page: the ones it listed went before they were read\n${nextPage}` : AFTER ? `  no more ${what.replace(" past the cursor", "")} past this cursor — the listing ends here` : `  no ${what}`);
    return 0;
  }
  // Under --key, --status counts the pending by pass, not this status's rows; only a pending page drains as it is decided (review passes 1 and 2).
  const more = capNote(status, KEY);
  out(`  ${rows.length} ${what.replace("proposals", "proposal(s)")}${lineageMode ? " (pending, then stale)" : ""}, most confident first${capped ? ` — ${lineageMode ? `pending and stale capped at ${limit} each` : `the first ${listedRows.length} of ${remaining}`}; ${more}` : ""}:\n`);
  // 067: a stale row's standing against the pools, beside its status. (A
  // row the pass settled needs no tag: its note begins with the marker.)
  const standing = rows.some((p) => p.status === "stale") ? (await readStaleStandings(ctx)).byId : new Map<string, never>();
  const proposals = withWriters(rows as unknown as Record<string, unknown>[], writers, read).map(normaliseProposal);
  if (!read) out(`  ${WRITERS_UNREAD}\n`);
  // SMD-2608: who decided each decided row, said once on a brain short of 114.
  const decided = (p: Listed) => p.status === "accepted" || p.status === "rejected";
  const reviewers = await reviewersOf(sql, rows.filter(decided).map((p) => p.id));
  if (reviewers === "no-114" && rows.some(decided)) out(`  ${REVIEWERS_UNREAD}\n`);
  rows.forEach((p, i) => {
    const np = proposals[i];
    const flags = standingFlags(np);
    // SMD-2533: a note cleaned to nothing prints nothing, as the reply's does.
    const note = p.review_note ? snippet(p.review_note, PROPOSAL_TEXT_MAX) : "";
    out(`  ${i + 1}. [${Number(p.confidence).toFixed(2)}] ${verdictPhrase(p.verdict)}${p.lineage ? "  LINEAGE PAIR" : ""}${flags.length ? "  WRITER" : ""}${p.status !== "pending" ? `  (${p.status}${p.status === "stale" ? ` — ${staleStandingText(standing.get(p.id) ?? { s: "waiting", keys: [] }, JOB)}` : ""}${p.reviewed_at ? ` ${day(p.reviewed_at)}` : ""}${stoodSide(np) ? `, the ${stoodSide(np)} side standing` : ""}${note ? `: ${note}` : ""})` : ""}`);
    // SMD-2533: behind its label, so a reason reading `ID: <uuid>` starts no line of its own; SMD-4849: a label that
    // says, before the reason, where a side it may repeat is outside text (pairLines).
    const reason = p.reason ? snippet(p.reason, PROPOSAL_TEXT_MAX) : "";
    for (const line of pairLines(reason, np, { older: p.older_created_at, newer: p.newer_created_at })) out(line);
    // The key through the replies' cleaner: a recorded one holding a newline starts no line of its own (review pass 2).
    out(`     proposal ${p.id}  cosine ${p.similarity === null ? "?" : Number(p.similarity).toFixed(3)}  judged by ${judgeKeyText(p.judge_key)} on ${day(p.judged_at)}`);
    // The row's reviewer as the tool's listing gives it (listedReviewer), so the two print one row in the same words (SMD-4825).
    if (reviewers !== "no-114" && decided(p)) out(`     decided by: ${reviewerText(listedReviewer(reviewers.get(p.id)))}`);
    // 070: a lineage pair — one side derived from the other — is never
    // proposed since 066; a row standing on one is said so, with the reject
    // while the row is the reviewer's.
    if (p.lineage) out(lineageLine(p));
    // SMD-2707: the side to stand is a capture-only key's text or of lower
    // trust; an accept takes --force, as on a lineage pair.
    if (flags.length) out(writerFlagLine(p.status, flags, np));
    if (p.status === "pending" || p.status === "stale") {
      // Commands as they run: a placeholder the shell cannot parse rather
      // than `newer|older`, which it would read as a pipe (review pass 3).
      // A stale row (063: a text moved under the verdict; 175: a rejudge was asked) is the next pass's
      // to replace or settle (067), and a reviewer's to decide sooner. Its accept takes --force where a
      // text has moved, as a pending row's does, and not for being stale: the accept reads the texts.
      // (Review pass 1 of SMD-4446 PR 4: the line gave --force for every stale row, so one set stale on
      // request at its texts was offered a flag that also waives the lineage and WRITER checks.)
      const dir = p.verdict === "conflict_undirected" ? " --direction <newer|older>" : "";
      // SMD-2707: an undirected verdict a flag splits gets one accept per
      // direction, --force on the one that needs it (review pass 1).
      const force = (d?: "newer" | "older") => (p.older_edited || p.newer_edited || p.lineage || flags.some((f) => !d || f.stands === d) ? " --force" : "");
      out(p.verdict === "conflict_undirected" && flags.length
        ? `     --accept ${p.id} --direction newer${force("newer")}    --accept ${p.id} --direction older${force("older")}    --reject ${p.id}`
        : `     --accept ${p.id}${dir}${force()}    --reject ${p.id}`);
    }
    out("");
  });
  // SMD-3249: where the next page starts, the cursor the tool's reply carries too.
  if (nextPage) out(nextPage);
  return rows.length;
}

/** What a --parts page says under its parts: the flags that decide one, and where the page gives what they take. */
const PARTS_DECIDE_LINE = "  to decide one: --accept-part <part id> --was <its status here>, or --reject-part the same way; for an accepted or a rejected part add --was-at <its `decided at:` time>; --force accepts one whose text has moved since it was judged, or one refused for who wrote the thought that shows it";
/**
 * --parts (SMD-4446 PR 3a): the settled parts in one status, or all, oldest judged first, each as partBlock prints
 * it (the list_settled_parts reply's words). Migration 163's listing through the one read the server's store makes
 * too (server-portable/part-listing.ts). Up to 50 a page; a capped page ends with the line that lists the next.
 */
export async function printParts(ctx: ReviewContext, word: PartSelectionWord): Promise<void> {
  const { sql, out, key: KEY, partsAfter: PARTS_AFTER } = ctx;
  const sel = partsSelection(word, KEY);
  const page = await listParts(sql, { status: word === "all" ? null : word, limit: 50, ...(KEY === undefined ? {} : { judgeKey: KEY }), ...(PARTS_AFTER ? { after: { judgedAt: PARTS_AFTER.judgedAt, id: PARTS_AFTER.id } } : {}) });
  const what = `${word === "all" ? "" : `${word} `}settled parts${KEY === undefined ? "" : ` judged by ${judgeKeyText(KEY)}`}`;
  const nextPage = page.next ? `  next page: ${partsFlags(sel)} --after ${partsCursor(sel, page.next.judgedAt, page.next.id)}` : null;
  if (page.parts.length === 0) {
    out(PARTS_AFTER ? `  no more ${what} past this cursor — the listing ends here` : `  no ${what}`);
    return;
  }
  // The page's count and, where more follow, the listing's total from the page's first on, as the tool's reply says
  // them (partsCount, SMD-5237: "3 of 83 pending settled part(s)"; until then this line ended "— the first 3 of 83").
  out(`  ${partsCount(page.parts.length, page.remaining)} ${what.replace("settled parts", "settled part(s)")}${PARTS_AFTER ? " past the cursor" : ""}, oldest judged first. ${PARTS_ARE}:\n`);
  // What WAITS means, once a page that shows a waiting part, as the tool's reply says it.
  if (page.parts.some(partWaits)) out(`  ${PARTS_WAIT_KEY}`);
  page.parts.forEach((p, i) => out(`${partBlock(p, i + 1, { indent: "  ", day })}\n`));
  // How one is decided, once a page that lists any, as --list's rows name --accept and --reject (SMD-4446 PR 3b-3).
  out(PARTS_DECIDE_LINE);
  if (nextPage) out(nextPage);
}

export async function printStale({ sql, out }: ReviewContext, days: number): Promise<void> {
  const rows = (await sql`SELECT entity_id, entity_type, name, thoughts, newest_at FROM stale_entities(make_interval(days => ${days}), 50)`) as
    { entity_id: string; entity_type: string; name: string; thoughts: number; newest_at: Stamp }[];
  if (rows.length === 0) {
    out(`  stale: no entity has gone ${days} days without a mention`);
    return;
  }
  out(`  stale: ${rows.length} entit${rows.length === 1 ? "y" : "ies"} nothing has mentioned in ${days} days (oldest first; reported, not acted on):`);
  // Names are one line each: control characters stripped and whitespace
  // collapsed, so a name cannot start a forged row (review pass 4) — NEL
  // among the breaks (SMD-2533). Cut as before, at 50 UTF-16 units with no
  // ellipsis, so the column keeps its width.
  for (const r of rows) out(`    ${r.entity_type.padEnd(12)} ${snippet(r.name, Infinity).slice(0, 50).padEnd(50)} ${r.thoughts} thought(s), last ${day(r.newest_at)}`);
}

/** Whether this brain stores judged relations: migration 084's write. */
export async function has084({ sql }: ReviewContext): Promise<boolean> {
  const [r] = (await sql`SELECT to_regprocedure('record_thought_relation(uuid, uuid, text, numeric, text, uuid, text, text, jsonb)') IS NOT NULL AS h`) as { h: boolean }[];
  return r.h === true;
}

/**
 * --list relations: the relations standing, newest first, with both
 * thoughts. An edge whose lineage fingerprint is no longer a side's text
 * was judged on a text that has since moved — said beside it (SMD-2726
 * closes such an edge through rebuild_derived; until then the next judging
 * of the pair replaces or closes it).
 */
export async function printRelations(ctx: ReviewContext, limit = 50): Promise<number> {
  const { sql, job: JOB, out, key: KEY } = ctx;
  const rows = (await sql`
    SELECT f.id, f.payload->>'relation' AS relation, (f.payload->>'confidence')::float AS confidence, f.payload->>'judge_key' AS judge_key, f.created_at,
           n.id::text AS newer_id, n.content AS newer_content, n.created_at AS newer_created_at,
           o.id::text AS older_id, o.content AS older_content, o.created_at AS older_created_at,
           (d.id IS NOT NULL AND (content_fingerprint_of(o.content) IS DISTINCT FROM d.input_fingerprints[1]
                                  OR content_fingerprint_of(n.content) IS DISTINCT FROM d.input_fingerprints[2])) AS edited,
           -- A superseded side leaves the candidate rule, so the pass never judges the pair again (review pass 3).
           EXISTS (SELECT 1 FROM thoughts s WHERE s.supersedes = o.id) AS older_superseded,
           EXISTS (SELECT 1 FROM thoughts s WHERE s.supersedes = n.id) AS newer_superseded
      FROM thought_facets f
      JOIN thoughts n ON n.id = f.thought_id
      JOIN thoughts o ON o.id = (f.payload->>'target')::uuid
      LEFT JOIN derivations d ON d.artifact_kind = 'relation' AND d.artifact_id = f.id AND d.produced_by = f.payload->>'judge_key'
     -- A distinct (102) is a pair judged apart, not a relation to review: --status counts it (SMD-3117). A work
     -- thread's edge (origin thread, 120) is no judgement to review (SMD-3306).
     WHERE f.kind = 'relation' AND f.valid_until IS NULL AND f.payload->>'origin' = 'judged'
       AND f.payload->>'relation' IS DISTINCT FROM 'distinct'
       -- --key (SMD-3248): one pass's relations alone, by the key its facet names.
       AND (${KEY ?? null}::text IS NULL OR f.payload->>'judge_key' = ${KEY ?? null}::text)
     ORDER BY f.created_at DESC, f.id
     LIMIT ${limit}`) as {
      id: string; relation: string; confidence: number | null; judge_key: string; created_at: Stamp;
      newer_id: string; newer_content: string; newer_created_at: Stamp; older_id: string; older_content: string; older_created_at: Stamp; edited: boolean;
      older_superseded: boolean; newer_superseded: boolean }[];
  if (rows.length === 0) {
    out(`  no relations${KEY === undefined ? "" : ` judged by ${KEY}`}`);
    return 0;
  }
  const phrase: Record<string, string> = { related: "related", evolves: "the NEWER evolves from the older", duplicate: "duplicates" };
  out(`  ${rows.length} relation(s)${KEY === undefined ? "" : ` judged by ${KEY}`}, newest first${rows.length === limit ? ` — the first ${limit}; ${KEY === undefined ? "--status counts them all" : "the rest are not listed"}` : ""}:\n`);
  rows.forEach((r, i) => {
    const marks = [r.edited && "EDITED SINCE JUDGED", r.older_superseded && "OLDER SUPERSEDED", r.newer_superseded && "NEWER SUPERSEDED", r.judge_key !== JOB && KEY === undefined && "ANOTHER JUDGE KEY"].filter(Boolean);
    out(`  ${i + 1}. [${r.confidence === null ? "—" : Number(r.confidence).toFixed(2)}] ${phrase[r.relation] ?? r.relation}${marks.length ? `  ${marks.join("  ")}` : ""}`);
    out(`     newer [${day(r.newer_created_at)}] ${snippet(r.newer_content)}\n        ID: ${r.newer_id}`);
    out(`     older [${day(r.older_created_at)}] ${snippet(r.older_content)}\n        ID: ${r.older_id}`);
    out(`     relation ${r.id}  judged by ${judgeKeyText(r.judge_key)} on ${day(r.created_at)}\n`);
  });
  return rows.length;
}

export type Counts = { pending: number; claimed: number; succeeded: number; failed: number; unpooled: number; thoughts: number; proposals: number };
export async function counts({ sql, job: JOB }: ReviewContext): Promise<Counts> {
  const rows = (await sql`
    SELECT status, count(*)::int AS c FROM thought_work_claims WHERE work_type = ${JOB} GROUP BY status`) as { status: string; c: number }[];
  const by = Object.fromEntries(rows.map((r) => [r.status, Number(r.c)]));
  // The pass's universe and its pool, from the one definition (migration
  // 029's consolidation_pool): entities, a vector, not superseded; the pool
  // is those with no row under this key.
  const [{ unpooled, thoughts }] = await sql`
    SELECT (SELECT count(*)::int FROM consolidation_pool(NULL)) AS thoughts,
           (SELECT count(*)::int FROM consolidation_pool(${JOB})) AS unpooled`;
  const [{ proposals }] = await sql`SELECT count(*)::int AS proposals FROM supersession_proposals WHERE status = 'pending'`;
  return { pending: by.pending ?? 0, claimed: by.claimed ?? 0, succeeded: by.succeeded ?? 0, failed: by.failed ?? 0, unpooled: Number(unpooled), thoughts: Number(thoughts), proposals: Number(proposals) };
}

export function printCounts({ out }: ReviewContext, c: Counts, label: string): void {
  out(
    `  ${label}: ${c.thoughts} thoughts with entities — ${c.succeeded} judged, ${c.failed} failed, ` +
      `${c.claimed} in flight, ${c.pending} pending, ${c.unpooled} not yet in the pool; ${c.proposals} proposal(s) pending review`
  );
}

export async function printQueue(ctx: ReviewContext, { statusOnly: STATUS_ONLY, dryRun: DRY_RUN, has102: HAS_102 }: { statusOnly: boolean; dryRun: boolean; has102: boolean }): Promise<void> {
  const { sql, job: JOB, out } = ctx;
  // 063 (SMD-1732): a stale row is a pending verdict whose texts moved under
  // it, or since 175 one an operator asked to have judged again; 067 (SMD-2297): the next pass judges the pair again and REPLACES the
  // row when it proposes the pair again, and SETTLES it — a rejection with
  // the pass's note — when it does not. The rejected count says how many are
  // the pass's; each stale row is placed against the pools (see
  // consolidate.ts's header, "Stale proposals").
  const [q] = await sql`
    SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
           count(*) FILTER (WHERE status = 'accepted')::int AS accepted,
           count(*) FILTER (WHERE status = 'rejected')::int AS rejected,
           count(*) FILTER (WHERE status = 'rejected' AND review_note LIKE ${`${PASS_SETTLED_PREFIX}%`})::int AS settled,
           count(*) FILTER (WHERE status = 'pending' AND verdict = 'conflict_undirected')::int AS undirected,
           -- 070 (SMD-2313): the unreviewed rows standing on a lineage pair — 066's predicate, as the run's stale read in consolidate.ts spells it — the reviewer's alone.
           (SELECT count(*)::int FROM supersession_proposals p JOIN thoughts o ON o.id = p.older_id JOIN thoughts n ON n.id = p.newer_id
             WHERE p.status IN ('pending', 'stale')
               AND (COALESCE(n.derived_from @> jsonb_build_array(o.id::text), false) OR COALESCE(o.derived_from @> jsonb_build_array(n.id::text), false))) AS lineage,
           -- The count above is this file's own SQL and reads on a brain at 068; the listing it points at is 110's (109's, 070's
           -- before SMD-3249), so its absence is said here rather than one command later (operator walkthrough, SMD-2313's fourth review pass).
           to_regprocedure('list_supersession_proposals(text, int, boolean, text, numeric, timestamptz, uuid)') IS NOT NULL AS has_110
    FROM supersession_proposals`;
  const stale = await readStaleStandings(ctx);
  // SMD-3248: the pending queue by the pass that judged it — the keys --list --key takes, most first. A reviewer grading
  // one pass (SMD-3115's per-decide-version precision) learns which passes the total holds without reading a listing.
  const byPass = (await sql`
    SELECT judge_key, count(*)::int AS n FROM supersession_proposals WHERE status = 'pending' GROUP BY judge_key ORDER BY n DESC, judge_key`) as { judge_key: string; n: number }[];
  out(`  queue: ${q.pending} pending (${q.undirected} without a direction), ${q.accepted} accepted, ${q.rejected} rejected${q.settled ? ` (${q.settled} by the pass)` : ""}${stale.total ? `, ${staleClause(ctx, stale)}` : ""}${q.lineage ? `, ${lineageClause(q.lineage, q.has_110)}` : ""} — --list shows them; --accept / --reject decides one`);
  if (byPass.length) out(pendingByPassLine(byPass));
  // Decide version 6 (SMD-4446): the settled parts, where the store stands and holds any, and where the ones that
  // wait stand. An undecided part that is no longer a judgement of its texts, stale or pending at a moved text, is
  // a decide-mode run's to take up, its pair judged again or the part removed, unless it waits for something else
  // (partsStanding). The read db/rebuild.ts --status and preflight make too. A failed claim is read under this
  // pass's key in decide mode alone (partsClaimsFor, review pass 3): this line is printed in judge mode too, by
  // --status and at the end of every run, where the key is one no decide run reads.
  const store = await partsStore(ctx);
  if (store.has && !store.reads) out(`  settled parts: ${PARTS_UNREAD}`);
  if (store.reads) {
    const [p] = (await sql`
      SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
             count(*) FILTER (WHERE status = 'accepted')::int AS accepted, count(*) FILTER (WHERE status = 'rejected')::int AS rejected
        FROM settled_parts`) as { pending: number; accepted: number; rejected: number }[];
    const claims = partsClaimsFor(JOB, "$1");
    const standing = partsStanding(claims);
    const [w] = (await sql.unsafe(standing.sql, typeof claims === "object" ? [JOB] : [])) as PartsStanding[];
    if (p.pending + w.stale + p.accepted + p.rejected > 0) {
      const waits = standing.words(w);
      // The listing is named, as the queue's line names --list (review pass 4: the line counted the parts and no line
      // any tool printed said how to read one, but --parts' own refusals and its next-page line). Review pass 5: by
      // the word that lists what the line counts, every status (a bare --parts lists the pending alone, so "--parts
      // shows them" sent a reader of "0 pending, 1 stale" to "no pending settled parts"); and only where the brain
      // holds the listing, as the queue's line asks after 110 before it names --list lineage (asked with the store's
      // own question since review pass 6).
      out(`  settled parts: ${p.pending} pending${w.moved ? ` (${w.moved} of them at a text that has moved since)` : ""}, ${w.stale} stale, ${p.accepted} accepted, ${p.rejected} rejected — ${store.lists ? "--parts all lists them (--parts alone, the pending)" : PARTS_LISTING_HINT}${waits ? `; of the ${Number(w.stale) + Number(w.moved)} that wait, ${waits}` : ""}`);
    }
  }
  // 084 (SMD-1873 PR 2): the relations the pass judged, standing.
  if (await has084(ctx)) {
    const [r] = (await sql`
      SELECT count(*) FILTER (WHERE f.payload->>'relation' = 'related')::int AS related,
             count(*) FILTER (WHERE f.payload->>'relation' = 'evolves')::int AS evolves,
             count(*) FILTER (WHERE f.payload->>'relation' = 'duplicate')::int AS duplicate,
             -- 102 (SMD-3117): a pair judged apart, counted on its own; the clauses after it are about the three.
             count(*) FILTER (WHERE f.payload->>'relation' = 'distinct')::int AS distinct_pairs,
             count(*) FILTER (WHERE f.payload->>'relation' IS DISTINCT FROM 'distinct' AND f.payload->>'judge_key' IS DISTINCT FROM ${JOB})::int AS other_key,
             -- --list relations' EDITED SINCE JUDGED, counted, over the listing's joins (review pass 4).
             count(*) FILTER (WHERE f.payload->>'relation' IS DISTINCT FROM 'distinct'
                                AND d.id IS NOT NULL AND (content_fingerprint_of(o.content) IS DISTINCT FROM d.input_fingerprints[1]
                                                          OR content_fingerprint_of(n.content) IS DISTINCT FROM d.input_fingerprints[2]))::int AS edited
        FROM thought_facets f
        JOIN thoughts n ON n.id = f.thought_id
        JOIN thoughts o ON o.id = (f.payload->>'target')::uuid
        LEFT JOIN derivations d ON d.artifact_kind = 'relation' AND d.artifact_id = f.id AND d.produced_by = f.payload->>'judge_key'
       -- The judge's alone: a work thread's edges (origin thread, 120) are the subjects' (SMD-3306).
       WHERE f.kind = 'relation' AND f.valid_until IS NULL AND f.payload->>'origin' = 'judged'`) as { related: number; evolves: number; duplicate: number; distinct_pairs: number; other_key: number; edited: number }[];
    // A pair this key no longer reaches keeps the relation another key judged (review pass 3).
    out(`  relations: ${r.related + r.evolves + r.duplicate} standing (${r.related} related, ${r.evolves} evolves, ${r.duplicate} duplicate${r.other_key ? `; ${r.other_key} judged under another key, which this pass replaces only for the pairs it judges again` : ""}${r.edited ? `; ${r.edited} on a text edited since judged` : ""}) — --list relations shows them` +
      (r.distinct_pairs ? `; ${r.distinct_pairs} pair(s) judged distinct — near neighbours the judge called unrelated, kept apart (102)` : ""));
    // 102 (SMD-3117): a brain short of it stores no distinct, which the next run says at its start; --status says it too (review pass 1).
    // Not in a run's own summary: the run says it at its start, and its relations line counts what it lost (review pass 2).
    if (!HAS_102 && (STATUS_ONLY || DRY_RUN)) out(`  distinct: not stored — ${NO_102}`);
    // A thought this key judged before 084 was applied has no relations, and
    // nothing re-judges it on its own: said here, with the statement that
    // puts exactly those back in the pool (review pass 4). The ledger is
    // the owner's; a role that cannot read it is not told.
    const before = (await sql`
      SELECT count(*)::int AS n, min(m.applied_at) AS at
        FROM thought_work_claims c, (SELECT applied_at FROM schema_migrations WHERE name LIKE '084%' ORDER BY applied_at LIMIT 1) m
       WHERE c.work_type = ${JOB} AND c.status = 'succeeded' AND c.finished_at < m.applied_at`.catch(() => [])) as { n: number; at: Date | null }[];
    if (before[0]?.n && before[0].at) {
      out(`  relations: ${before[0].n} thought(s) judged under this key before 084 was applied have none — to judge them again: ` +
        `DELETE FROM thought_work_claims WHERE work_type = '${JOB.replaceAll("'", "''")}' AND status = 'succeeded' AND finished_at < '${new Date(before[0].at).toISOString()}'`);
    }
  } else {
    out("  relations: not stored — this brain lacks migration 084, so related, evolves, duplicate and unrelated verdicts are counted only (cd db && bun migrate.ts --url <owner's url>)");
  }
}

/**
 * 067: the newer thoughts of stale proposals this run must re-pool under its
 * own key — those of a pair BOTH sides of which have a vector (without one
 * the pair cannot be judged; the reembed pool writes it, and the run after
 * sees the thought here — the older side too, or a row whose older thought
 * lost its vector re-pooled the newer on every run and re-judged its other
 * pairs each time, first review pass, run-it) and no live or failed claim
 * here: a pass under another key never had them, a pass under this key
 * finished them before the row went stale (a claim 063's rebuild requeued
 * under the ROW's key sits pending there — the operator's hint, not this
 * pass's pool), and a failed claim is --retry-failed's (015). A thought the
 * pool rule itself would add (no claim row under this key at all) is left to
 * `enqueue_thoughts`, so --dry-run's count and the run agree (first review
 * pass, run-it: the dry run counted such a thought twice).
 *
 * Not, in judge mode, the thought of a stale proposal on a pair this pass
 * leaves (leavesParts; SMD-4446 PR 2b-2, review pass 5). The thought in hand
 * leaves that pair and its proposal, its claim succeeds, and this read took
 * it up again at the next pass and at every one after: its other pairs
 * asked again each time, the pair left once more (run: the next run pooled
 * the same 3 thoughts again and judged them, as its dry run said it would).
 * A decide-mode pass settles such a proposal or fails the thought's claim,
 * so its read needs no such term. A function, so no reader takes the text
 * without it.
 */
export const staleRepoolSql = async ({ leavesParts }: ReviewContext): Promise<string> => staleToPoolSql(await leavesParts());
export async function staleToRepool(ctx: ReviewContext): Promise<number> {
  const { sql, job: JOB } = ctx;
  return Number(((await sql.unsafe(`SELECT count(*)::int AS n FROM (${await staleRepoolSql(ctx)}) s`, [JOB])) as { n: number }[])[0].n);
}
export async function repoolStale(ctx: ReviewContext): Promise<number> {
  const { sql, job: JOB } = ctx;
  const stale = await staleRepoolSql(ctx);
  // Tried again where a thought was deleted under it or the server broke a deadlock (repooled, review pass 1).
  return repooled(async () => Number(((await sql.unsafe(`SELECT count(*)::int AS n FROM (SELECT requeue_thought_work($1, s.id) FROM (${stale}) s) r`, [JOB])) as { n: number }[])[0].n));
}

/**
 * Whether this brain has the parts' store (151), and this role may read it: --status, --dry-run and a judge-mode
 * pass run where neither holds. And whether it holds their listing (163), which a status line asks before it names
 * --parts.
 */
export async function partsStore({ sql }: ReviewContext): Promise<PartsStoreRow> {
  const [s] = (await sql.unsafe(PARTS_STORE_SQL)) as PartsStoreRow[];
  return { has: Boolean(s.has), reads: Boolean(s.has) && Boolean(s.reads), lists: Boolean(s.lists) };
}
/**
 * How many thoughts a run would pool again for a settled part that waits (partsToPoolSql), for the dry run. Not
 * the thoughts a stale proposal already pools (staleToRepool), nor those not yet in the pool: a run queues those
 * first, so the dry run's counts add up to the thoughts judged.
 */
export async function partsToRepool(ctx: ReviewContext): Promise<number> {
  const { sql, job: JOB } = ctx;
  return Number(((await sql.unsafe(`
    SELECT count(*)::int AS n FROM (${partsToPoolSql()}) w
     WHERE w.id NOT IN (SELECT consolidation_pool($1)) AND w.id NOT IN (SELECT p.id FROM (${await staleRepoolSql(ctx)}) p)`, [JOB])) as { n: number }[])[0].n);
}
/**
 * Decide version 6 (SMD-4446 PR 2b-2): pools again the newer thought of each settled part that waits
 * (partsToPoolSql), as a stale proposal's thought is pooled, and says how many it queued. It writes no status and
 * takes no lock (review pass 1: it set each such part stale first, under the supersession advisory lock, at every
 * poll): a thought in hand reads its own waiting parts as it is judged.
 */
export async function repoolForParts({ sql, job: JOB }: ReviewContext): Promise<number> {
  return repooled(async () => Number(((await sql.unsafe(`SELECT count(*)::int AS n FROM (SELECT requeue_thought_work($1, w.id) FROM (${partsToPoolSql()}) w) r`, [JOB])) as { n: number }[])[0].n));
}

/** What a run short of 102 says: both remedies, as 079's does — the ledger may already record 102 under a hand re-apply of 084 (review pass 1). */
export const NO_102 = "this brain lacks migration 102: apply it (cd db && bun migrate.ts --url <owner's url>), or, where the ledger already records 102 and 084 was re-applied by hand over it, re-apply (add --reapply)";
/**
 * 084 (SMD-1873 PR 2): whether the pass stores its related, evolves and
 * duplicate verdicts as relations — the migration applied, and this role
 * able to write them: INSERT on thought_facets is the structure group's,
 * UPDATE on it and on thoughts (the row locks) and the derivations writes
 * the capture group's. Without either, the verdicts are counted and the run
 * says why, rather than failing every thought on a permission error.
 */
export async function relationsOff(ctx: ReviewContext): Promise<string | null> {
  const { sql } = ctx;
  if (!(await has084(ctx))) return "this brain lacks migration 084 (cd db && bun migrate.ts --url <owner's url>)";
  // ob1_record_derivation upserts (INSERT … ON CONFLICT DO UPDATE … RETURNING),
  // so derivations needs all three (review pass 3). An UPDATE granted on a
  // column is enough for the row locks and the close, so the UPDATE terms
  // read any column (review pass 4: a column grant read as none).
  const [g] = (await sql`
    SELECT current_user AS role, has_table_privilege('thought_facets', 'INSERT') AS fi, has_any_column_privilege('thought_facets', 'UPDATE') AS fu,
           has_any_column_privilege('thoughts', 'UPDATE') AS tu, has_table_privilege('derivations', 'INSERT') AS di,
           has_any_column_privilege('derivations', 'UPDATE') AS du, has_table_privilege('derivations', 'SELECT') AS ds`) as ({ role: string } & Record<string, boolean>)[];
  // Each group named for what this role lacks of it, and only that (review pass 4).
  const lackOn = (table: string, privs: [string, boolean][]) => {
    const lacked = privs.filter(([, has]) => !has).map(([p]) => p);
    return lacked.length ? `${lacked.length > 1 ? `${lacked.slice(0, -1).join(", ")} and ${lacked.at(-1)}` : lacked[0]} on ${table}` : "";
  };
  const structure = !g.fi;
  const captureLacks = [lackOn("thought_facets", [["UPDATE", g.fu]]), lackOn("thoughts", [["UPDATE", g.tu]]), lackOn("derivations", [["INSERT", g.di], ["UPDATE", g.du], ["SELECT", g.ds]])].filter(Boolean);
  const capture = captureLacks.length > 0;
  if (!structure && !capture) return null;
  const what = [structure && "INSERT on thought_facets (the structure group)", capture && `${captureLacks.join(", ")} (the capture group)`].filter(Boolean).join(" and ");
  const groups = [capture && "capture", structure && "structure"].filter(Boolean).join(",");
  return `this role lacks ${what} — cd db && bun migrate.ts --url <owner's url> --grant ${g.role} --groups ${groups}${structure ? " (the structure group also writes source rows, links and citations: Postgres grants INSERT on thought_facets per table)" : ""}`;
}

/** The judge calls 079 saves over a set of thoughts (`ids` selects one `id` column; $1 is its parameter), and the set's size. */
export async function ticketCallsSaved({ sql, k: K, minSim: MIN_SIM }: ReviewContext, ids: string, param: string): Promise<{ n: number; t: number }> {
  const [r] = (await sql.unsafe(`
    SELECT coalesce(sum(least($2::int, k.n + consolidation_linked_ticket_pairs_left_out(s.id, $3::float)) - k.n), 0)::int AS n, count(*)::int AS t
      FROM (${ids}) s CROSS JOIN LATERAL (SELECT count(*)::int AS n FROM consolidation_candidates(s.id, $2::int, $3::float)) k`, [param, K, MIN_SIM])) as { n: number; t: number }[];
  return { n: Number(r.n), t: Number(r.t) };
}
/**
 * Whether the candidate rule leaves out pairs of two tickets Linear links (079, SMD-2448): where the rule's body
 * carries 079's sentinel, not merely where its helpers stand, since 063 or 066 re-applied by hand over 079 keeps
 * the helpers and puts back a body that pairs them (preflight warns of that state). One read for the run and for a
 * --rejudge request (review pass 4 of SMD-4446 PR 4). A function over the caller's client, which sends the statement
 * as the run always sent it: a tagged one, its text in the template. (As a text handed to sql.unsafe, the run's
 * start statement was out of reach of the live suite's start-outage hooks, which read a tagged call's text: two
 * rows of the sleep shard failed in CI, at the head that first made it so.)
 */
export async function candidateRuleHas079(sql: SQL): Promise<boolean> {
  return ((await sql`
    SELECT COALESCE((SELECT prosrc LIKE '%ob1:linked-tickets-not-paired%' FROM pg_proc WHERE oid = to_regprocedure('consolidation_candidates(uuid, int, float)')), false)
           AND to_regprocedure('consolidation_linked_ticket_pairs_left_out(uuid, float)') IS NOT NULL AS has_079`) as { has_079: boolean }[])[0].has_079 === true;
}
/**
 * What the leftover rule reads of a stale proposal's pair, as a SELECT list over the proposal `p`, its older thought
 * `o` and its newer one `me`: each side's vector, and the candidate rule's other terms. One text for the pass's
 * read of a thought's stale rows and for a --rejudge request's read of its pair (SMD-4446 PR 4, review pass 2).
 * `lineage_pair` is 066's own predicate (SMD-2292: a derivation and its input are never paired), NULL-safe;
 * `a_day_apart`, 029's day rule: the older thought captured at least a calendar day (UTC) before the newer.
 */
export const STALE_PAIR_TERMS_SQL = `(o.embedding IS NULL) AS older_vectorless, (me.embedding IS NULL) AS newer_vectorless,
             CASE WHEN o.embedding IS NOT NULL AND me.embedding IS NOT NULL THEN 1 - (o.embedding <=> me.embedding) END AS similarity,
             (SELECT count(DISTINCT a.entity_id)::int FROM thought_entities a JOIN thought_entities b ON b.entity_id = a.entity_id
               WHERE a.thought_id = p.older_id AND b.thought_id = p.newer_id) AS shared,
             (o.supersedes = p.newer_id OR me.supersedes = p.older_id
              OR EXISTS (SELECT 1 FROM thoughts s WHERE s.supersedes IN (p.older_id, p.newer_id))) AS superseded,
             (COALESCE(me.derived_from @> jsonb_build_array(o.id::text), false) OR COALESCE(o.derived_from @> jsonb_build_array(me.id::text), false)) AS lineage_pair,
             ((o.created_at AT TIME ZONE 'UTC')::date < (me.created_at AT TIME ZONE 'UTC')::date) AS a_day_apart`;
export type StalePairTerms = { older_vectorless: boolean; newer_vectorless: boolean; similarity: number | null; shared: number; superseded: boolean; lineage_pair: boolean; a_day_apart: boolean };
/**
 * Why a pair is no candidate, from the rule's own terms: a side superseded, a lineage pair, two tickets Linear
 * links, no shared entity, or under this run's similarity floor (a stricter --min-sim than the one the pair was
 * proposed under settles it, for good until a text moves: the flag is the rule); the day rule and a raw change no
 * write function makes are the remainder. The words of the pass's settle of such a stale pair. They were a
 * --rejudge request's refusal of one too (review pass 2 of SMD-4446 PR 4); since review pass 5 that refusal is
 * pairLeftTheRule's, which names the day rule itself.
 */
export async function notCandidateWhy(ctx: ReviewContext, olderId: string, newerId: string, t: StalePairTerms, has079: boolean): Promise<string> {
  return (await notCandidateWhateverTheVectors(ctx, olderId, newerId, t, has079))
    ?? (t.similarity !== null && t.similarity < ctx.minSim ? `under the similarity floor ${ctx.minSim} (cosine ${t.similarity.toFixed(3)})`
      : "outside the candidate rule (the day rule, or a change no write function makes)");
}
/**
 * Whether a pair has left the candidate rule, by the rule's terms read for that one pair, and why; null where every
 * term admits it, or where only a vector is missing (the similarity floor then waits for it). A --rejudge request's
 * read (review pass 5 of SMD-4446 PR 4): it asks before the proposal is stale, when the rule's own function
 * leaves the pair out for its pending proposal, and that function ranks every neighbour of the newer thought.
 * The terms are consolidation_candidates' (079's body): a term that function gains is to be added here.
 */
async function pairLeftTheRule(ctx: ReviewContext, olderId: string, newerId: string, t: StalePairTerms, has079: boolean): Promise<string | null> {
  return (await notCandidateWhateverTheVectors(ctx, olderId, newerId, t, has079))
    ?? (!t.a_day_apart ? "its two thoughts captured on one day, or the older one after the newer (the day rule)"
      : t.similarity !== null && t.similarity < ctx.minSim ? `under the similarity floor ${ctx.minSim} (cosine ${t.similarity.toFixed(3)})`
      : null);
}
/**
 * Why a pair is no candidate by the terms that need no vector, or null where none of them holds: what is so of a
 * pair whether or not each side has a vector yet. The first terms of both readers: notCandidateWhy (the pass's
 * settle) and pairLeftTheRule (a --rejudge request). Apart from the rest for a request on a pair a side of which
 * has no vector (review pass 3 of SMD-4446 PR 4): such a pair waits for its vector, and the pass then settles it
 * unjudged where one of these holds. (The day rule needs no vector either, and is pairLeftTheRule's: the pass's
 * own note names it in its remainder.)
 */
async function notCandidateWhateverTheVectors(ctx: ReviewContext, olderId: string, newerId: string, t: StalePairTerms, has079: boolean): Promise<string | null> {
  return t.superseded ? "a side superseded"
    : t.lineage_pair ? "a lineage pair — one side derived from the other (066's rule)"
    // 079 (SMD-2448): read through its own predicate, only where 079 stands — the function exists nowhere else.
    : has079 && await linkedTickets(ctx, olderId, newerId) ? "two tickets Linear links — each its own record (079's rule)"
    : t.shared === 0 ? "no shared entity"
    : null;
}
/** 079's predicate on two thoughts by id — the reason a stale proposal no longer meets the candidate rule. */
async function linkedTickets({ sql }: ReviewContext, olderId: string, newerId: string): Promise<boolean> {
  const [r] = (await sql`SELECT consolidation_tickets_linked(o.metadata, n.metadata) AS l FROM thoughts o, thoughts n WHERE o.id = ${olderId}::uuid AND n.id = ${newerId}::uuid`) as { l: boolean }[];
  return r?.l === true;
}
/** --status and --dry-run: over the thoughts the next run judges — pending, not yet pooled, re-pooled for a stale proposal or, in decide mode, for a settled part that waits, and failed under --retry-failed. */
export async function printTicketCalls(ctx: ReviewContext, { has079: HAS_079, retryFailed: RETRY_FAILED, dryRun: DRY_RUN, limit: LIMIT }: { has079: boolean; retryFailed: boolean; dryRun: boolean; limit: number }): Promise<void> {
  const { job: JOB, out, jev, k: K } = ctx;
  if (!HAS_079) {
    out("  tickets: pairs of two tickets Linear links are still judged — consolidation_candidates is from before migration 079: apply it (cd db && bun migrate.ts --url <url>), or, where the ledger already records 079 and 063 or 066 was re-applied by hand over it, re-apply (add --reapply)");
    return;
  }
  // The thoughts the next run judges: those pending, those its pool step adds, and those it pools again, for a
  // stale proposal and, in decide mode, for a settled part that waits (review pass 1: the last were left out, so
  // this line said 0 thoughts beside a dry run's "judge 5").
  const forParts = jev && (await partsStore(ctx)).reads ? ` UNION SELECT id FROM (${partsToPoolSql()}) w` : "";
  const { n, t } = await ticketCallsSaved(ctx,
    `SELECT thought_id AS id FROM thought_work_claims WHERE work_type = $1 AND status IN ('pending'${RETRY_FAILED ? ", 'failed'" : ""})
     UNION SELECT consolidation_pool($1) UNION SELECT id FROM (${await staleRepoolSql(ctx)}) r${forParts}`, JOB);
  out(`  tickets: ${n} judge call(s) fewer over the ${t} thought(s) still to judge${DRY_RUN && LIMIT ? " (before --limit)" : ""} — pairs of two tickets Linear links left out at --k ${K} (079)`);
}

/**
 * What a review reads beyond the context: what it was asked (--list, --parts,
 * --accept or --reject with --direction, --force and --note, --accept-part or
 * --reject-part with the read the decision is made on, --stale's days), the
 * pass as the decision's actor and its name, and the run's check of the
 * caller's signal. `was` is the part's status as its reader saw it, which
 * consolidate.ts's reviewProblem held to a part's status, and `wasAt`, for a
 * decided part, the time of that decision (SMD-4446 PR 3b-3).
 */
export type ReviewRun = {
  list: string | undefined;
  parts: PartSelectionWord | undefined;
  accept: string | undefined;
  reject: string | undefined;
  rejudge: string | undefined;
  acceptPart: string | undefined;
  rejectPart: string | undefined;
  was: PartStatus | undefined;
  wasAt: string | undefined;
  direction: string | undefined;
  force: boolean;
  note: string | undefined;
  staleDays: number;
  passActor: () => ReturnType<typeof actorPayload>;
  actorName: string;
  stoppedEarly: () => boolean;
};

/** 175's answers (rejudge_supersession_proposal): the request made, already standing, or met by a judgement the pass made while it waited (`judged`); or a refusal as a value. */
type Rejudged = { ok: boolean; error?: string; action?: "requested" | "stands" | "judged"; id?: string; was?: string; status?: string; newer_id?: string };
/** Postgres's words for a brain short of 175: no such function. */
const REJUDGE_MISSING = /rejudge_supersession_proposal\(uuid\) does not exist/;

/**
 * --accept or --reject, --rejudge, --accept-part or --reject-part, --list, --parts and
 * --stale: a decision first, a proposal's or a settled part's, or a request to judge a proposal's pair again, then
 * the listings and the stale entities it was asked for, in that order. A --after
 * time Postgres cannot read is refused before anything is written. Returns the
 * run's exit code: 0, 1 when a decision or a request is refused or a migration
 * it needs is missing, 2 for that --after, 130 for a caller's signal before a
 * decision or a request.
 */
export async function review(ctx: ReviewContext, run: ReviewRun): Promise<number> {
  const { sql, out, err, after: AFTER, partsAfter: PARTS_AFTER } = ctx;
  const { list: LIST, parts: PARTS, accept: ACCEPT, reject: REJECT, rejudge: REJUDGE, acceptPart: ACCEPT_PART, rejectPart: REJECT_PART, was: WAS, wasAt: WAS_AT, direction: DIRECTION, force: FORCE, note: NOTE, staleDays: STALE_DAYS, passActor, actorName, stoppedEarly } = run;
  let code = 0;
  // A --after time Postgres cannot read — a year 0, past its range, which the cursor's shape admits — is the caller's,
  // refused in --after's words before anything is written (review pass 2: refused at the listing, it came after a
  // --reject beside it had written, and its exit 2 replaced the decision's). Only a hand-made cursor reaches here.
  if (AFTER ?? PARTS_AFTER) {
    if (!(await sql`SELECT ${(AFTER ?? PARTS_AFTER)!.judgedAt}::timestamptz`.then(() => true, (e: unknown) => (timeCastFailed(e) ? false : Promise.reject(e))))) {
      err(`--after takes the cursor a ${PARTS_AFTER ? "--parts" : "--list"} page printed (next page: … --after <cursor>), as it was given: this one's time is not one Postgres reads.`);
      return 2;
    }
  }
  if (ACCEPT || REJECT) {
    // The key resolved; the decision is the next write (review pass 1).
    if (stoppedEarly()) return 130;
    const decision = ACCEPT ? "accept" : "reject";
    const id = (ACCEPT ?? REJECT)!;
    // The guard, the decision, what its lapse cleared and the reviewer the
    // row records, in one transaction under 029's lock — the REST core's
    // review_supersession_proposal runs the same (SMD-3338): an accept on a
    // lineage pair (070) or flagged WRITER (094) is refused unless --force
    // says the reviewer has read both texts and both writers and means it,
    // 029's rule for a text edited since judged. A refusal writes nothing.
    const res = await reviewProposal(sql, { id, decision, note: NOTE ?? null, direction: DIRECTION === "newer" || DIRECTION === "older" ? DIRECTION : null, force: FORCE, actor: passActor(), actorName });
    const writers = res.writers;
    // A brain short of 094: said, and the other checks answer as before.
    if (writers === "no-094") err(`  ${WRITERS_UNREAD} The writer check did not run: cd db && bun migrate.ts --url <url>`);
    if (res.ok) {
      if (decision === "accept") {
        out(`  accepted ${id}: ${res.superseding_id} now supersedes ${res.superseded_id}${res.written ? "" : " (the pointer already held that value)"}; the change is in thought_audit under ${actorName}`);
        // SMD-2707: a second write the reviewer did not ask for, onto a third
        // thought — said, with the thought it named.
        for (const l of res.lapsed ?? []) {
          out(`  lapsed: ${l.id} no longer supersedes ${l.onto} — its capturer's capture-only pointer, cleared by this accept`);
        }
      } else {
        out(`  rejected ${id}${res.cleared ? `: the supersedes pointer this proposal had set is cleared` : ""}`);
      }
      // SMD-2608: what the row records as its reviewer — a brain short of 114 records none, said so.
      // In the replies' sentence, its form for a proposal (SMD-4825).
      out(res.reviewer === "no-114" ? `  the ${decision} records no reviewer on the row: ${SHORT_OF_114}` : `  decided by: ${reviewerText(res.reviewer ?? null)}`);
    } else {
      code = 1;
      const why: Record<string, string> = {
        NOT_FOUND: "no such proposal (or the thought it names is gone)",
        // The flags with the pointers the accept would also clear: the last
        // text read before --force (review pass 5).
        WRITER: `${writers && writers !== "no-094" ? writerFlagsText(res.flags ?? [], writers.sides) : (res.flags ?? []).map(standingFlagText).join("; ")}. ${writers && writers !== "no-094" ? `newer ${proposalWriterLine(writers.newer)}; older ${proposalWriterLine(writers.older)}. ` : ""}Read both with --list ${writers && writers !== "no-094" ? writers.status : "pending"} and pass --force if that side should stand${writers && writers !== "no-094" && writers.edited ? " (--force also accepts over a text edited since judged)" : ""}${writers && writers !== "no-094" && writers.status === "rejected" ? "; left as it is, it stays rejected" : `, or --reject ${id}`}`,
        LINEAGE_PAIR: `one side's derived_from names the other — a derivation and its input, a pair the pass never proposes since 066; accepting archives the input while the derivation still names it. ${res.status === "rejected" ? "Left as it is, it stays rejected, the expected decision" : `${rejectLineage(id)} is the expected decision`}; pass --force (with --direction on an undirected verdict) if the pointer is what you mean${writers && writers !== "no-094" && writers.flags.length ? ` — it also accepts over its WRITER flag: ${writers.flags.map(standingFlagText).join("; ")}` : ""}`,
        DIRECTION_REQUIRED: `the judge did not say which is current (${res.verdict}); pass --direction newer or --direction older`,
        ALREADY_ACCEPTED: `already accepted (${res.superseding_id} carries the pointer); --reject it first to undo`,
        EDITED_SINCE: `the ${res.older_edited && res.newer_edited ? "older and newer thoughts have" : res.older_edited ? "older thought has" : "newer thought has"} been edited since the pair was judged, so the verdict is about a text that is gone; read both with --list and pass --force if it still holds`,
        ALREADY_SUPERSEDES: `${res.superseding_id} already supersedes a third thought, ${res.current}; the column holds one predecessor, so decide which — edit that thought, or --reject this`,
        WOULD_CYCLE: `writing this pointer would close a loop through ${res.superseded_id}; refused`,
        // 032: update_thought's answer when the thought to be superseded was
        // deleted between the proposal and the acceptance.
        SUPERSEDES_NOT_FOUND: `${res.superseded_id} no longer exists, so there is nothing to supersede; --reject this`,
      };
      err(`  ${decision} refused: ${why[res.error ?? ""] ?? res.error}`);
    }
  }
  if (REJUDGE) {
    // No key is resolved for a request, which records nobody; it is the next write.
    if (stoppedEarly()) return 130;
    // 175's request (SMD-4446 PR 4): a pending proposal set stale, under 029's lock, and nothing else written. A
    // brain short of 175 has no such function: the one error the request meets there, named with its file.
    //
    // Before it, a read of the pair (review pass 2). A pair the candidate rule no longer admits is not judged again:
    // the pass settles its stale proposal with no judgement of its texts (the leftover rule), a rejection no second
    // request reopens, and records no part. So such a request is refused with the rule's reason, in the pass's own
    // words but for the day rule (pairLeftTheRule names it; the pass's note leaves it in its remainder), and nothing
    // is written. A pair a side of which has no vector is no candidate yet and waits, as the pass leaves it: asked
    // for, with its standing said; but not where a term that needs no vector already rules it out (review pass 3):
    // the vector's arrival changes none of those. Only the similarity floor waits for the vector.
    //
    // The pair is read by the rule's own terms (pairLeftTheRule), one pair's worth, with no write and no lock. The
    // rule's function cannot be asked of a pending row, whose pair it leaves out, and it ranks every thought that
    // shares an entity with the newer one before a pair can be picked from it. Pass 2 asked it inside the request's
    // transaction, under the supersession advisory lock (every review, settle and rebuild waited for the read);
    // pass 4 asked it in a transaction that set the row stale under its own lock and rolled back (a decision on
    // that proposal then waited on the row holding the advisory lock, and the brain behind it: review pass 5). A
    // term the rule gains is to be added to the terms here, as the pass's settle note needs it too. A row that
    // moves between this read and the request is answered by the function as it stands then.
    type Pair = StalePairTerms & { status: string; older_id: string; newer_id: string };
    const [pair] = (await sql`
      SELECT p.status, p.older_id::text AS older_id, p.newer_id::text AS newer_id, ${sql.unsafe(STALE_PAIR_TERMS_SQL)}
        FROM supersession_proposals p JOIN thoughts o ON o.id = p.older_id JOIN thoughts me ON me.id = p.newer_id
       WHERE p.id = ${REJUDGE}::uuid AND p.status IN ('pending', 'stale')`) as Pair[];
    const probed = {
      pending: pair?.status === "pending",
      // Whether 079's exclusion is the rule's, read as the run reads it (candidateRuleHas079; review pass 4 of SMD-4446
      // PR 4: read as "its predicate exists", a brain with 063 re-applied over 079 was refused a pair its rule admits).
      why: pair ? await pairLeftTheRule(ctx, pair.older_id, pair.newer_id, pair, await candidateRuleHas079(sql)) : null,
    };
    if (probed.pending && probed.why !== null) {
      code = 1;
      err(`  rejudge refused: its pair no longer meets the candidate rule — ${probed.why}. A run would settle the proposal with no judgement of its texts and record no part, and that rejection is the pass's to reopen, not a request's. Nothing is written: the proposal stays pending (--reject decides it; --min-sim beside --rejudge reads the rule under the floor the pass runs with)`);
    } else {
      const res = await sql`SELECT rejudge_supersession_proposal(${REJUDGE}::uuid) AS r`
        .then((rows: { r: Rejudged }[]) => rows[0].r, (e: unknown) => (REJUDGE_MISSING.test((e as Error).message) ? null : Promise.reject(e)));
      if (res === null) {
        err(`  --rejudge needs migration 175 (db/migrations/175_rejudge_proposal.sql): it is not applied on this brain (cd db && bun migrate.ts --url <url>), or it is recorded and the function was dropped since (cd db && bun migrate.ts --url <url> --reapply runs every file again, with the server and every worker stopped)`);
        code = 1;
      } else if (res.ok && res.action === "judged") {
        // The pass replaced the row while the request waited on it: the judgement asked for has just been made.
        out(`  ${REJUDGE} was judged again while the request waited: the pass has replaced the proposal, which is pending anew; nothing written (--list shows it)`);
      } else if (res.ok) {
        // Where the row stands against this pass's pool, in --list stale's words: which run takes it up. By the id as
        // the store spells it (review pass 3 of SMD-4446 PR 4: an id typed in capitals found no standing, and was
        // said to wait for the next run whatever held it).
        const stands = (await readStaleStandings(ctx)).byId.get(String(res.id ?? REJUDGE).toLowerCase());
        if (!stands) {
          // Stale no more by this read: a run or a reviewer reached it since the request. A line of its own (review
          // pass 4 of SMD-4446 PR 4: said inside "the proposal is stale now (…)", it was followed by the run that
          // would take it up).
          out(`  rejudge asked for ${REJUDGE}: ${res.action === "requested" ? "it was set stale" : "it was stale already"}, and a run or a reviewer has reached it since: it is stale no more (--list all shows where it stands)`);
        } else {
          const standing = staleStandingText(stands, ctx.job);
          const after = probed.why === null
            ? `the run that takes it up judges its pair again, its newer thought ${res.newer_id} in hand, then replaces the proposal or settles it`
            : `its pair no longer meets the candidate rule (${probed.why}), so the run that takes it up settles it with no judgement of its texts`;
          out(res.action === "requested"
            ? `  rejudge asked for ${REJUDGE}: the proposal is stale now (${standing}); ${after} (--status places it; --list stale shows it). Where the sleep scheduler runs the pass and the brain is idle, that run begins at its next whole read of the work (its --rescan), or sooner once a vector arrives`
            : `  ${REJUDGE} is stale already (${standing}); ${after}; nothing written`);
        }
      } else {
        code = 1;
        const status = snipText(res.status ?? "unknown", 20);
        const why: Record<string, string> = {
          NOT_FOUND: "no such proposal (or the thought it names is gone)",
          NOT_PENDING: `the proposal is ${status}: a decision stands, and only a pending proposal is judged again on request${res.status === "accepted" ? ` (--reject ${REJUDGE} undoes the accept, and that rejection then holds the pair)` : ""}`,
        };
        err(`  rejudge refused: ${why[res.error ?? ""] ?? res.error}`);
      }
    }
  }
  if ((ACCEPT_PART || REJECT_PART) && WAS !== undefined) {
    // The key resolved; the decision is the next write.
    if (stoppedEarly()) return 130;
    const decision = ACCEPT_PART ? "accept" : "reject";
    const flag = ACCEPT_PART ? "--accept-part" : "--reject-part";
    const id = (ACCEPT_PART ?? REJECT_PART)!;
    // 171's decision and the reviewer the row records, in one transaction (part-review.ts): the one decision the
    // REST core's review_settled_part makes (SMD-4446 PR 3b-2), on the read --was and --was-at give. A refusal
    // writes nothing, and no decision writes a thought. A brain short of 171 has no seven-argument form: the one
    // error a part's decision meets there, named with its file.
    const res = await reviewPart(sql, { id, decision, note: NOTE ?? null, force: FORCE, was: WAS, wasAt: WAS_AT === undefined ? null : isoTime(WAS_AT, false) ?? WAS_AT, actor: passActor() })
      .catch((e: unknown) => (PART_REVIEW_MISSING.test((e as Error).message) ? null : Promise.reject(e)));
    if (res === null) {
      err(`  ${flag} needs migration 171 (db/migrations/171_part_decisions.sql), which this brain has not applied: cd db && bun migrate.ts --url <url>`);
      code = 1;
    } else if (res.ok) {
      out(decision === "accept"
        ? `  accepted part ${id}${res.was === "rejected" ? ", which was rejected" : res.was === "stale" ? ", which was stale" : ""}: fetch shows it on the thought that holds its statement, while that text says it; no thought was written${res.forced ? " (forced over a text edited since the part was judged, which the part records)" : ""}${res.writerForced ? ` (forced over who wrote the ${res.writerForced.shownBy} thought, whose words show the part settled: ${partWriterWhy(res.writerForced)}; the part's row does not record that)` : ""}`
        : `  rejected part ${id}${res.was === "accepted" ? ", which was accepted: it is no longer shown on its thought, and what its accept recorded is cleared" : res.was === "stale" ? ", which was stale" : ""}`);
      // Who the row records, in the listing's words, and for a name with no agent this door's cause, as a
      // proposal's decision says it here (reviewerText, NO_AGENT_CAUSE: the replies' sentence since SMD-4825).
      // Review pass 1: the line gave none.
      const by = reviewerText(res.reviewer, undefined, "part");
      out(`  decided by: ${by}${by.endsWith(", no agent id recorded") ? ` (${NO_AGENT_CAUSE})` : ""}`);
      out(`  to decide it again: --was ${res.status} --was-at ${res.reviewedAt}`);
    } else {
      code = 1;
      const status = snipText(res.status ?? "unknown", 20);
      const listed = (PART_STATUSES as readonly string[]).includes(res.status ?? "") ? res.status : "all";
      const decidedNow = res.status === "accepted" || res.status === "rejected";
      // A part no longer as read. Review pass 1, three things. The line gave the part's status and the time of its
      // decision as flags to pass, which made the refusal the read: an operator, or an agent over MCP with the same
      // words, overrode another reviewer's decision on it without seeing who had decided or with what note. It
      // names the listing that shows them and gives no time. Where the part already is what the decision would
      // make it, another reviewer made that decision since, and there is nothing to do: the flags it gave were
      // then refused as a repeat. And where --was is right and --was-at is not, it says that, not that --was is wrong.
      // Review pass 2. A decision that repeats the status --was gives, with a --was-at that is not the decision's,
      // is the plain repeat: nobody need have decided since, and the line said a reviewer had (the "already" arm
      // was asked before the status was compared with --was). And each line that sends its reader to --parts says
      // the listing is paged: a part under review is the one judged last, and no flag reads a part by its id
      // (SMD-5317; run with 56 rejected parts, the part the line named was on the second page).
      const made = decision === "accept" ? "accepted" : "rejected";
      const repeat = { accepted: "already accepted; the decision would change nothing (--reject-part takes it off its thought)", rejected: "already rejected; the decision would change nothing (--accept-part puts it on the thought that holds its statement)" };
      const PAGED = `; --parts lists the oldest judged first, a page at a time, so a part judged lately can be pages on, by each page's \`next page:\` line`;
      const staleRead = res.status === made
        ? WAS === made
          ? repeat[made]
          : `the part is already ${status}: a reviewer made that decision since --parts showed it, so there is nothing to do (--parts ${listed} shows who decided it and with what note)${PAGED}`
        : res.status === WAS
          ? `the part is ${status}, as --was says, but its decision is not the one --was-at gives: it was decided again since, or --was-at is not its \`decided at:\` time to the millisecond. Read it again with --parts ${listed}: its block says who decided it, when and with what note, and a decision made on that read passes that \`decided at:\` time as --was-at${PAGED}`
          : `the part is not as --was says: it is ${status} now. Read it again with --parts ${listed} before deciding${decidedNow ? `: its block says who decided it, when and with what note, and a decision made on that read passes --was ${status} and that \`decided at:\` time as --was-at` : res.status === "stale" || res.status === "pending" ? `, and decide it with --was ${status}` : ""}${PAGED}`;
      const why: Record<string, string> = {
        NOT_FOUND: "no such part. A part's id is on its block's `part <id> — judged by …` line under --parts: the two `ID:` lines there are its thoughts', and a `proposal <id>` is --accept's or --reject's. If this was a part's id, a thought it names is gone, or the pass judged its statement again at a text that moved, which is another part with another id",
        STALE_READ: staleRead,
        // SMD-4446 PR 3b-5: the proposals' WRITER rule read for a part (part-review.ts's guard). The thought an
        // accept believes is the one whose words show the part settled.
        WRITER: res.writer
          ? `an accept would settle this statement on the word of the ${res.writer.shownBy} thought, and ${partWriterWhy(res.writer)}; read both with --parts ${WAS}, then pass --force if the part still holds${res.edited ? " (--force also accepts over a text edited since the part was judged)" : ""}${WAS === "rejected" ? "" : ", or --reject-part it"}${PAGED}`
          : "WRITER",
        ALREADY_ACCEPTED: repeat.accepted,
        ALREADY_REJECTED: repeat.rejected,
        // The listing that shows this part, by the status given; no reject offered for a part that is rejected; and
        // for an undecided one the third choice, the pass's (review pass 1: "read both with --parts" listed the
        // pending parts for a rejected or a stale one, and "or --reject-part it" was refused as a repeat).
        EDITED_SINCE: `the ${res.olderEdited && res.newerEdited ? "older and newer thoughts have" : res.olderEdited ? "older thought has" : "newer thought has"} been edited since the part was judged, so it was judged at a text that has since changed; read both with --parts ${WAS}, then pass --force if the part still holds${WAS === "rejected" ? "" : ", or --reject-part it"}${WAS === "pending" || WAS === "stale" ? ", or leave it: a decide-mode run of the pass takes a waiting part up where it can (--status says how many)" : ""}${PAGED}`,
      };
      err(`  ${decision} refused: ${why[res.error] ?? res.error}`);
    }
  }
  if (LIST === "relations") {
    if (!(await has084(ctx))) {
      err("  --list relations needs migration 084 (db/migrations/084_judged_relations.sql), which this brain has not applied: cd db && bun migrate.ts --url <url>");
      code = 1;
    } else await printRelations(ctx);
  } else if (LIST !== undefined) {
    // 070 (SMD-2313), 109 (SMD-3248), then 110 (SMD-3249): a brain at 109 or
    // before under this tree has no seven-argument listing — the one error every --list
    // meets there, named with its file rather than a driver stack
    // (definitions probe, SMD-2313's second review pass).
    try { await printList(ctx, LIST === "all" ? undefined : LIST); } catch (e) {
      if (!/list_supersession_proposals\(text, ?integer, ?boolean, ?text, ?numeric, ?timestamp with time zone, ?uuid\) does not exist/.test((e as Error).message)) throw e;
      err("  --list needs migration 110 (db/migrations/110_listing_pages.sql), which this brain has not applied: cd db && bun migrate.ts --url <url>");
      code = 1;
    }
  }
  if (PARTS !== undefined) {
    // A brain short of 163 under this tree has no listing, and neither has one that records 163 whose listing was
    // dropped since: the one error --parts meets on either, named with its file and the run that mends each.
    try { await printParts(ctx, PARTS); } catch (e) {
      if (!PARTS_LISTING_MISSING.test((e as Error).message)) throw e;
      err(`  --parts: ${PARTS_LISTING_HINT}`);
      code = 1;
    }
  }
  if (STALE_DAYS > 0) await printStale(ctx, STALE_DAYS);
  return code;
}

/**
 * What --status and --dry-run read beyond the context: which was asked, the
 * options a dry run's "would" line names, and the run's state as it stands
 * when they are asked — whether this role may store relations, and whether
 * 079 and 102 are applied.
 */
export type StatusRun = {
  statusOnly: boolean;
  dryRun: boolean;
  retryFailed: boolean;
  limit: number;
  workers: number;
  ttl: number;
  heartbeat: number;
  relationsOff: string | null;
  has079: boolean;
  has102: boolean;
};

/**
 * --status, or --dry-run. It prints the claim counts, the lease holders, the
 * review queue (with the settled parts and the relations standing), whether
 * this role would store relations, the judge calls 079 saves (or that no
 * thought has entities yet) and the failed rows. A dry run then says what a
 * run would do. It writes nothing to the database and returns the run's exit
 * code, 0.
 */
export async function printStatus(ctx: ReviewContext, run: StatusRun): Promise<number> {
  const { sql, job: JOB, out, err, cfg, jev, k: K, minConfidence: MIN_CONFIDENCE } = ctx;
  const { statusOnly: STATUS_ONLY, dryRun: DRY_RUN, retryFailed: RETRY_FAILED, limit: LIMIT, workers: WORKERS, ttl: TTL, heartbeat: HEARTBEAT, relationsOff: RELATIONS_OFF, has079: HAS_079, has102: HAS_102 } = run;
  const c = await counts(ctx);
  printCounts(ctx, c, STATUS_ONLY ? "status" : "before");
  if (c.claimed > 0) for (const h of await leaseHolders(sql, JOB)) out(describeHolder(h, JOB));
  await printQueue(ctx, { statusOnly: STATUS_ONLY, dryRun: DRY_RUN, has102: HAS_102 });
  // 084 present but this role cannot write relations: say so before a run drops them (review pass 3).
  if (RELATIONS_OFF && (await has084(ctx))) out(`  relations: a run under this role would store none — ${RELATIONS_OFF}`);
  if (c.thoughts > 0) await printTicketCalls(ctx, { has079: HAS_079, retryFailed: RETRY_FAILED, dryRun: DRY_RUN, limit: LIMIT });
  if (c.thoughts === 0) out("  no thought has extracted entities yet — run db/extract-entities.ts first; this pass pairs thoughts by the entities they share");
  if (c.failed > 0) {
    err(`  failed rows (${Math.min(c.failed, 10)} of ${c.failed}):`);
    await printFailures(sql, JOB, err);
  }
  if (DRY_RUN) {
    const restale = await staleToRepool(ctx);
    // PR 2b-2: the thoughts a decide-mode run would judge again for a settled part that waits (a count: a dry run writes nothing).
    const reparts = jev && (await partsStore(ctx)).reads ? await partsToRepool(ctx) : 0;
    const todo = c.pending + c.unpooled + restale + reparts + (RETRY_FAILED ? c.failed : 0);
    out(
      `\n  would: ${RETRY_FAILED ? `return ${c.failed} failed rows to the pool; ` : ""}` +
        `add ${c.unpooled} thoughts to the pool${restale ? ` and re-pool ${restale} for stale proposals` : ""}${reparts ? ` and re-pool ${reparts} for settled parts whose text has moved` : ""}; judge ${LIMIT ? Math.min(LIMIT, todo) : todo} thought(s) against up to ${K} older neighbour(s) each with ${jev ? `${cfg.decider} through the tier, ${cfg.judgeModel} naming the settled parts of each pair it calls outdates at >= ${MIN_CONFIDENCE},` : cfg.judgeModel} ` +
        `and ${WORKERS} worker(s), ${TTL} s leases renewed every ${HEARTBEAT} s. Nothing was written.`
    );
  }
  return 0;
}
