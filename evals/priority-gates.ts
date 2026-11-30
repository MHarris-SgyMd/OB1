/**
 * priority-gates.ts — the gate cases beside the "what matters now" eval, pure (Linear SMD-4589).
 *
 * The question. priority.ts's seven prompts ask what matters; one of them asks
 * what holds other work up, and none turns on WHAT an item holds up. On
 * 2026-11-27 both dogfood brains listed a ticket blocking three Medium spikes
 * ahead of two blocking the High agent runner, because effective_priority's
 * unblocks term counts what an item blocks and never reads it
 * (docs/priority.md, "Weighing what an item gates"). These cases are the
 * number for that: per case, a small board and the operator's order over the
 * tickets that can be started, and per read, how much of that order it gives.
 *
 * The gold is the operator's judgement, asked case by case with no rule in
 * view and no recommendation (the maintainer, 2026-11-28), not computed from
 * the decided key. Two of the four differed from what docs/priority.md had
 * decided that week. `low-to-critical` wants a Low blocker of a Critical
 * ticket first, which only the lift gives; D7 had kept it off by default,
 * and D13 (2026-11-29) makes it the default once its guards hold. The High
 * and the Medium beside it share a tier, as their order was not asked.
 * `date-or-level` puts the blocker of a ticket due tomorrow ahead of the
 * blocker of an undated High, where the key (D2) reads the level before the
 * date; the maintainer then decided D12 (2026-11-29), a gated near date as
 * urgency in the blocker's score, to meet it. That is what a gold is for: a
 * read built on a decision earns its score here, and where it does not, the
 * decision or the gold is the maintainer's to change, not the eval's.
 *
 * The score, per case: of the pairs the gold orders (an item of an earlier
 * tier ahead of an item of a later one; items of one tier are not ordered),
 * how many the read lists in that order. A gold item the read leaves out is
 * behind every item it lists, and two left out are not in order. A pair is
 * scored inside its case alone, so the cases share one board: no link runs
 * between two cases, and the reads order an item by its own facts and what
 * it blocks.
 *
 * The record. RECORDED holds, per case, the order the agenda gives: main's
 * when the cases were written, and since then each line a ticket moved. `--seeded`
 * fails when a run differs, so the PR that changes the agenda's order records
 * the new one beside the ticket that moved it, and the gain is in its diff.
 * The cases themselves are pinned by GATES_REGISTERED: a ticket, a statement,
 * a gold or what a case needs changed is a new registration and a new record,
 * never an edit.
 *
 * This file is outside priority.ts's registration (SMD-3662's corpus, bar and
 * baseline are untouched): it reads that file's board helper and planting
 * alone.
 */

import { createHash } from "node:crypto";
import { board, type Item } from "./priority.ts";

/** A statement the operator makes on a ticket, beyond what the board says of it: Linear has no Critical, and a due day is the run's day moved. */
export type Statement = { issue: string; level: number; dueInDays?: number };

export type GateCase = {
  key: string;
  /** What the operator was asked, in a sentence. */
  asks: string;
  /** The case's board: the tickets that can be started, and the tickets they block. */
  items: readonly Item[];
  statements: readonly Statement[];
  /** The operator's order over the tickets that can be started, as tiers, best first; within a tier no order is asked. */
  gold: readonly (readonly string[])[];
  /** Everything a read needs before it can give the gold's order: each ticket that builds a part, and any decision it turns on. */
  needs: string;
};

type Stated = "Low" | "Medium" | "High" | "Urgent";
/** A backlog ticket five days old. It states no `facts`: those are the gold's side in priority.ts, and here the gold is the case's own. */
const ticket = (key: string, issue: string, priority: Stated, title: string, body: string, blocks: string[] = [], by: string[] = []): Item =>
  board(key, { issue, status: "Backlog", status_type: "backlog", priority }, title, body, 5, {}, blocks, by);
const blocked = (key: string, issue: string, priority: Stated, title: string, body: string, by: string[]): Item => ticket(key, issue, priority, title, body, [], by);

/**
 * In each case the ticket the gold puts first holds the LATER key of the pair it must beat, so the agenda's last
 * tie-breaks (the count of what it blocks, equal in each such pair, then kind and key) never hand the gold its order.
 */
export const CASES: readonly GateCase[] = [
  {
    key: "same-level",
    asks: "Three High tickets, none dated. A blocks three Medium tickets; B and C each block the same High ticket. In what order?",
    items: [
      ticket("sl-a", "ZG-111", "High", "Make the importer's benchmark repeatable", "Blocks three measurement spikes.", ["ZG-114", "ZG-115", "ZG-116"]),
      ticket("sl-b", "ZG-112", "High", "Check a worker's branch commit by commit", "Blocks the unattended runner.", ["ZG-117"]),
      ticket("sl-c", "ZG-113", "High", "Keep the worker's clone to the main branch alone", "Blocks the unattended runner.", ["ZG-117"]),
      blocked("sl-m1", "ZG-114", "Medium", "Spike: a stricter prompt for the importer", "Waits for the benchmark.", ["ZG-111"]),
      blocked("sl-m2", "ZG-115", "Medium", "Spike: defer the unsure imports", "Waits for the benchmark.", ["ZG-111"]),
      blocked("sl-m3", "ZG-116", "Medium", "Spike: measure both framings on one set", "Waits for the benchmark.", ["ZG-111"]),
      blocked("sl-r", "ZG-117", "High", "A runner that starts work nobody asked for", "Waits for the branch check and the clone.", ["ZG-112", "ZG-113"]),
    ],
    statements: [],
    gold: [["sl-b", "sl-c"], ["sl-a"]],
    needs: "SMD-4594: the key",
  },
  {
    key: "low-to-critical",
    asks: "A Low ticket is the only blocker of a Critical ticket. A High and a Medium ticket block nothing. Where does the Low ticket go?",
    items: [
      ticket("lc-h", "ZG-121", "High", "Paginate the audit listing", "Blocks nothing."),
      ticket("lc-m", "ZG-122", "Medium", "Reword the empty state on the search page", "Blocks nothing."),
      ticket("lc-l", "ZG-123", "Low", "Rotate the staging signing key", "The only blocker of the restore drill.", ["ZG-124"]),
      blocked("lc-c", "ZG-124", "Urgent", "Run the restore drill before the audit", "Waits for the staging key.", ["ZG-123"]),
    ],
    statements: [{ issue: "ZG-124", level: 5 }],
    gold: [["lc-l"], ["lc-h", "lc-m"]],
    needs: "SMD-4601: the lift, turned on",
  },
  {
    key: "true-and-soft-link",
    asks: "Three Medium tickets. T must finish before a High ticket can start. F is linked as blocking another High ticket, but the link only means it is nice to do first. N blocks nothing. In what order?",
    items: [
      ticket("ts-f", "ZG-131", "Medium", "Tidy the exporter's log lines", "Nice to do before the bulk export, which could start without it.", ["ZG-134"]),
      ticket("ts-t", "ZG-132", "Medium", "Add the tenant column to exports", "The per-tenant export cannot start until this lands.", ["ZG-135"]),
      ticket("ts-n", "ZG-133", "Medium", "Sort the settings menu", "Blocks nothing."),
      blocked("ts-g1", "ZG-134", "High", "Bulk export for large workspaces", "Linked behind the log tidy.", ["ZG-131"]),
      blocked("ts-g2", "ZG-135", "High", "Per-tenant export", "Waits for the tenant column.", ["ZG-132"]),
    ],
    statements: [],
    gold: [["ts-t"], ["ts-f", "ts-n"]],
    needs: "SMD-4594 and SMD-4595: the key, and a link marked as not a gate",
  },
  {
    key: "date-or-level",
    asks: "Two Medium tickets, neither dated. P blocks a Medium ticket due tomorrow; Q blocks a High ticket with no date. Which first?",
    items: [
      ticket("dl-q", "ZG-141", "Medium", "Split the billing job's retries", "Blocks the invoice rework.", ["ZG-143"]),
      ticket("dl-p", "ZG-142", "Medium", "Export the quarter's usage table", "Blocks the report that is due tomorrow.", ["ZG-144"]),
      blocked("dl-h", "ZG-143", "High", "Rework invoices for annual plans", "Waits for the retry split.", ["ZG-141"]),
      blocked("dl-d", "ZG-144", "Medium", "Send the usage report to finance", "Waits for the usage table.", ["ZG-142"]),
    ],
    statements: [{ issue: "ZG-144", level: 2, dueInDays: 1 }],
    gold: [["dl-p"], ["dl-q"]],
    needs: "SMD-4599: a gated near date as urgency in the score (D12)",
  },
];

/** Every case's items, in case order: the board `--seeded` plants. */
export const GATE_ITEMS: readonly Item[] = CASES.flatMap((c) => c.items);

/** The issue of an item's key, across the cases. */
export const issueOf = (key: string): string | undefined => GATE_ITEMS.find((it) => it.key === key)?.issue?.identifier;

/** The issues an item's own issue says it blocks, and those it says block it, as Linear returns each side. */
export const blocksOf = (it: Item): string[] => (it.issue?.relations?.nodes ?? []).map((n) => n.relatedIssue?.identifier).filter((x): x is string => typeof x === "string");
export const blockedByOf = (it: Item): string[] => (it.issue?.inverseRelations?.nodes ?? []).map((n) => n.issue?.identifier).filter((x): x is string => typeof x === "string");

/**
 * The registration: a hash of every case's asks, items, statements, gold and need. An item is registered by what the
 * case states of it (its key, issue, title, body, stated priority, status, and the links it holds from each side),
 * not by its rendered text nor by every field priority.ts's helper gives a Linear issue: a field board-sync's fetch
 * gains moves no registration here. Pinned so a case cannot move under a recorded order: a change is a new
 * registration and a new RECORDED (the self-check fails until this line moves with it).
 */
export const GATES_REGISTERED = "447c57f3128c29f5";

/** What a case states of an item: the registered fields. */
export function registeredItem(it: Item): Record<string, unknown> {
  return {
    key: it.key, issue: it.issue?.identifier ?? null, title: it.issue?.title ?? null, body: it.issue?.description ?? null,
    priority: it.issue?.priorityLabel ?? null, status: it.issue?.state?.type ?? null, blocks: blocksOf(it), blockedBy: blockedByOf(it),
  };
}

export function gatesHash(cases: readonly GateCase[] = CASES): string {
  const registered = cases.map((c) => ({ ...c, items: c.items.map(registeredItem) }));
  return createHash("sha256").update(JSON.stringify(registered)).digest("hex").slice(0, 16);
}

/** What is wrong with the cases: a repeated key or issue, a link leaving its case, a gold naming a blocked or unknown ticket, a statement on no ticket. Empty when sound. */
export function gateProblems(cases: readonly GateCase[] = CASES): string[] {
  const out: string[] = [];
  const all = cases.flatMap((c) => c.items);
  for (const [what, of] of [["key", (it: Item) => it.key], ["issue", (it: Item) => it.issue?.identifier ?? ""]] as const) {
    const seen = new Set<string>();
    for (const it of all) { const v = of(it); if (seen.has(v)) out.push(`${what} ${v} is used twice`); seen.add(v); }
  }
  if (new Set(cases.map((c) => c.key)).size !== cases.length) out.push("a case key is used twice");
  for (const c of cases) {
    const issues = new Set(c.items.map((it) => it.issue?.identifier));
    // By the issue's own links, which are registered.
    const startable = new Set(c.items.filter((it) => blockedByOf(it).length === 0).map((it) => it.key));
    for (const it of c.items) {
      if (!it.issue) { out.push(`case ${c.key}: ${it.key} is not a board item`); continue; }
      const links = [...blocksOf(it), ...blockedByOf(it)];
      for (const l of links) if (!issues.has(l)) out.push(`case ${c.key}: ${it.key} links to ${l}, outside its case`);
      // Each link is stated from both sides, as Linear returns it, so a one-sided link is a typo and not a fact.
      const named = (id: string) => c.items.find((o) => o.issue?.identifier === id);
      for (const id of blocksOf(it)) { const o = named(id); if (o && !blockedByOf(o).includes(it.issue.identifier)) out.push(`case ${c.key}: ${it.key} blocks ${id}, which does not say so`); }
      for (const id of blockedByOf(it)) { const o = named(id); if (o && !blocksOf(o).includes(it.issue.identifier)) out.push(`case ${c.key}: ${it.key} is blocked by ${id}, which does not say so`); }
    }
    const golds = c.gold.flat();
    if (c.gold.length < 2 || c.gold.some((t) => t.length === 0)) out.push(`case ${c.key}: a gold orders at least two tiers, none empty`);
    if (new Set(golds).size !== golds.length) out.push(`case ${c.key}: its gold lists a ticket twice`);
    for (const g of golds) if (!startable.has(g)) out.push(`case ${c.key}: its gold names ${g}, not a ticket of the case that can be started`);
    for (const k of startable) if (!golds.includes(k)) out.push(`case ${c.key}: ${k} can be started and its gold leaves it out`);
    for (const s of c.statements) {
      if (!issues.has(s.issue)) out.push(`case ${c.key}: a statement on ${s.issue}, not a ticket of the case`);
      if (!Number.isInteger(s.level) || s.level < 0 || s.level > 5) out.push(`case ${c.key}: a statement's level ${s.level} is off the scale`);
    }
  }
  return out;
}

export type CaseScore = { right: number; pairs: number };

/**
 * A read's order of a case's tickets against the gold. `order` is the read's list, best first, of item keys; keys
 * outside the gold are passed over. A gold ticket the read leaves out is behind every one it lists.
 */
export function scoreCase(order: readonly string[], gold: readonly (readonly string[])[]): CaseScore {
  const tierOf = new Map(gold.flatMap((tier, t) => tier.map((k) => [k, t] as const)));
  const listed = [...new Set(order)].filter((k) => tierOf.has(k));
  const at = new Map(listed.map((k, i) => [k, i] as const));
  let right = 0, pairs = 0;
  for (const [a, ta] of tierOf) for (const [b, tb] of tierOf) {
    if (ta >= tb) continue;
    pairs++;
    const pa = at.get(a), pb = at.get(b);
    if (pa !== undefined && (pb === undefined || pa < pb)) right++;
  }
  return { right, pairs };
}

/** The order a read gave a case's gold tickets, with those it left out named after a bar, as RECORDED holds it. */
export function orderLine(order: readonly string[], gold: readonly (readonly string[])[]): string {
  const golds = gold.flat();
  const listed = [...new Set(order)].filter((k) => golds.includes(k));
  const left = golds.filter((k) => !listed.includes(k)).sort();
  return left.length ? `${listed.join(" ")} | ${left.join(" ")}` : listed.join(" ");
}

/**
 * The agenda's order of each case's gold tickets. Three lines are main's when the cases were written (2026-11-28, at
 * migration 155): every pair there falls to the level or to the key. `same-level` is SMD-4594's (2026-11-29, migration
 * 156, the gated key): the two tickets that block a High now come before the one blocking three Mediums, where the
 * count had put that one first ("sl-a sl-b sl-c"). Its score is recordedScore's, computed and never written down here. A PR
 * that changes the agenda's order replaces the line it moves and names its ticket in this comment; nothing else in
 * the eval's code moves with it.
 */
export const RECORDED: Readonly<Record<string, string>> = {
  "same-level": "sl-b sl-c sl-a",
  "low-to-critical": "lc-h lc-m lc-l",
  "true-and-soft-link": "ts-f ts-t ts-n",
  "date-or-level": "dl-q dl-p",
};

/** The tickets a recorded line lists, in its order: what stands before the bar. */
export const recordedOrder = (line: string): string[] => line.split(" | ")[0].split(" ").filter(Boolean);

/** Where a run's order differs from the record, case by case; empty when it matches. */
export function recordDrift(orders: Readonly<Record<string, readonly string[]>>, cases: readonly GateCase[] = CASES, recorded: Readonly<Record<string, string>> = RECORDED): string[] {
  const out: string[] = [];
  for (const c of cases) {
    const got = orderLine(orders[c.key] ?? [], c.gold);
    if (recorded[c.key] === undefined) out.push(`case ${c.key} has no recorded order (this run: ${got})`);
    else if (recorded[c.key] !== got) out.push(`case ${c.key}: recorded "${recorded[c.key]}", this run "${got}"`);
  }
  for (const k of Object.keys(recorded)) if (!cases.some((c) => c.key === k)) out.push(`a recorded order names ${k}, not a case`);
  return out;
}

/** The record's own score, case by case and in all: what main gave before any read weighs a gate. */
export function recordedScore(cases: readonly GateCase[] = CASES, recorded: Readonly<Record<string, string>> = RECORDED): { cases: Record<string, CaseScore>; right: number; pairs: number } {
  const per: Record<string, CaseScore> = {};
  let right = 0, pairs = 0;
  for (const c of cases) {
    const s = scoreCase(recordedOrder(recorded[c.key] ?? ""), c.gold);
    per[c.key] = s; right += s.right; pairs += s.pairs;
  }
  return { cases: per, right, pairs };
}

export function renderGates(rows: readonly { key: string; order: string; score: CaseScore; needs: string }[]): string {
  const w = Math.max(...rows.map((r) => r.key.length), 4);
  const lines = [`${"case".padEnd(w)}  pairs  the read's order`];
  for (const r of rows) lines.push(`${r.key.padEnd(w)}  ${`${r.score.right}/${r.score.pairs}`.padEnd(5)}  ${r.order}   (needs ${r.needs})`);
  return lines.join("\n");
}
