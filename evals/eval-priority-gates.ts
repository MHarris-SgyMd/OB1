#!/usr/bin/env bun
/**
 * eval-priority-gates.ts — does the agenda weigh what an item gates? (SMD-4589.)
 *
 * The cases, the operator's gold, the score and the recorded order are
 * evals/priority-gates.ts's; this file runs them.
 *
 *   bun eval-priority-gates.ts --self-check
 *       The cases against their registration, the score against hand-known
 *       answers, the record against the cases. No database, no model.
 *
 *   ../db/with-postgres.sh bun eval-priority-gates.ts --seeded
 *       Resets the schema at DATABASE_URL (test-support's guards:
 *       refuseHeldDatabase refuses a database holding thoughts unless
 *       OB1_FIXTURE_RESET=1, and resetSchema a non-loopback one unless
 *       OB1_ALLOW_REMOTE_DB=1), plants every case's board as board-sync would
 *       (priority.ts's plantRows and plantFacts) and the operator's
 *       statements beside it, and reads the agenda once, through the store,
 *       at its default flags. Prints each case's order beside its gold,
 *       the pairs it gives and what a read needs to give the rest.
 *       Exits 1 when a ticket the gold orders cannot be started, when a
 *       blocked ticket is listed as startable, when a statement did not take,
 *       or when a case's order differs from priority-gates.ts's RECORDED.
 *       Keyless: no model and no embedder is called.
 */

import { SQL } from "bun";
import { createAssert, refuseHeldDatabase, resetSchema } from "../db/test-support.ts";
import { SqlStore } from "../server-portable/store-sql.ts";
import { dayFrom, OPERATOR, plantFacts, plantRows, seedRow, STUB_DIM, STUB_MODEL } from "./priority.ts";
import {
  CASES, GATE_ITEMS, GATES_REGISTERED, RECORDED, gateProblems, gatesHash, issueOf, orderLine, recordDrift, recordedOrder, recordedScore, renderGates, scoreCase,
  type GateCase,
} from "./priority-gates.ts";

async function selfCheck(): Promise<void> {
  const { assert, report } = createAssert();

  // The cases.
  assert(gateProblems().length === 0, `the cases are sound (${gateProblems().join("; ") || "no problem"})`);
  assert(gatesHash() === GATES_REGISTERED, `the cases are the registered ones (${gatesHash()}, registered ${GATES_REGISTERED}): a change is a new registration and a new RECORDED, never an edit`);
  const moved = CASES.map((c, i) => (i === 0 ? { ...c, gold: [...c.gold].reverse() } : c));
  assert(gatesHash(moved) !== gatesHash(), "a gold reversed is another registration");
  const restated = CASES.map((c) => (c.statements.length ? { ...c, statements: c.statements.map((s) => ({ ...s, level: 0 })) } : c));
  assert(gatesHash(restated) !== gatesHash(), "a statement changed is another registration");
  const retexted = CASES.map((c) => ({ ...c, items: c.items.map((it) => ({ ...it, text: `${it.text} (rendered another way)` })) }));
  assert(gatesHash(retexted) === gatesHash(), "a board item is registered by what the case states of it, not by its rendered text");
  const refetched = CASES.map((c) => ({ ...c, items: c.items.map((it) => ({ ...it, issue: { ...it.issue!, url: "https://example.invalid/moved", updatedAt: "2027-01-01T00:00:00.000Z" } })) }));
  assert(gatesHash(refetched) === gatesHash(), "a field the case does not state (the issue's url, its clock) moves no registration");
  const relabelled = CASES.map((c, i) => (i === 0 ? { ...c, items: c.items.map((it, j) => (j === 0 ? { ...it, issue: { ...it.issue!, priorityLabel: "Low" } } : it)) } : c));
  assert(gatesHash(relabelled) !== gatesHash(), "a ticket's stated priority changed is another registration");
  assert(gatesHash(CASES.map((c, i) => (i === 0 ? { ...c, needs: "nothing" } : c))) !== gatesHash() && CASES.every((c) => c.needs.length > 0), "every case says what a read needs to meet it, and that is registered");
  assert(JSON.stringify(CASES[1].gold) === JSON.stringify([["lc-l"], ["lc-h", "lc-m"]]), "low-to-critical asks only what the operator answered: the Low first; the High and the Medium share a tier");
  assert(CASES.length === 4 && CASES.map((c) => c.key).join(" ") === "same-level low-to-critical true-and-soft-link date-or-level", "the four cases the operator ordered, in the order asked");
  assert(GATE_ITEMS.length === CASES.reduce((n, c) => n + c.items.length, 0) && GATE_ITEMS.every((it) => it.issue && it.writer === "board-sync"), "every item is a board item, planted as board-sync's");
  assert(issueOf("sl-a") === "ZG-111" && issueOf("nope") === undefined, "an item's issue is found by its key");

  // The tie-break never hands the gold its order: where the gold orders two tickets of one level that both block
  // something, the one it puts first holds the later issue key.
  const later = (a: string, b: string) => issueOf(a)! > issueOf(b)!;
  assert(later("sl-b", "sl-a") && later("sl-c", "sl-a") && later("ts-t", "ts-f") && later("dl-p", "dl-q"), "in each such pair the gold's first ticket has the later key");

  // What makes a set of cases unsound.
  const [first] = CASES;
  const bad = (c: GateCase) => gateProblems([c]).join("; ");
  assert(bad({ ...first, gold: [["sl-a", "sl-b", "sl-c"]] }).includes("at least two tiers"), "a gold of one tier orders nothing and is refused");
  assert(bad({ ...first, gold: [["sl-b", "sl-c"], ["sl-a", "sl-r"]] }).includes("sl-r, not a ticket of the case that can be started"), "a gold naming a blocked ticket is refused");
  assert(bad({ ...first, gold: [["sl-b"], ["sl-a"]] }).includes("sl-c can be started and its gold leaves it out"), "a startable ticket the gold leaves out is refused");
  assert(bad({ ...first, gold: [["sl-b", "sl-c"], ["sl-a", "sl-b"]] }).includes("twice"), "a gold listing a ticket twice is refused");
  assert(bad({ ...first, statements: [{ issue: "ZG-999", level: 3 }] }).includes("not a ticket of the case"), "a statement on a ticket outside the case is refused");
  assert(bad({ ...first, statements: [{ issue: "ZG-117", level: 6 }] }).includes("off the scale"), "a statement's level off the six-point scale is refused");
  assert(gateProblems([first, { ...CASES[1], items: [...CASES[1].items, first.items[0]] }]).some((p) => p.includes("used twice")), "an item in two cases is refused");
  assert(bad({ ...first, items: first.items.filter((it) => it.key !== "sl-r") }).includes("outside its case"), "a link to a ticket outside its case is refused");
  const oneSided = first.items.map((it) => (it.key === "sl-r" ? { ...it, issue: { ...it.issue!, inverseRelations: { nodes: (it.issue!.inverseRelations?.nodes ?? []).slice(0, 1) } } } : it));
  assert(bad({ ...first, items: oneSided }).includes("which does not say so"), "a link stated from one side alone is refused");

  // The score, on hand-known orders.
  const gold3 = [["x"], ["y"], ["z"]];
  const s = (order: string[], gold: string[][]) => { const r = scoreCase(order, gold); return `${r.right}/${r.pairs}`; };
  assert(s(["x", "y", "z"], gold3) === "3/3", "the gold's own order scores every pair");
  assert(s(["z", "y", "x"], gold3) === "0/3", "the gold reversed scores none");
  assert(s(["y", "x", "z"], gold3) === "2/3", "one swap at the top loses one pair");
  assert(s(["x", "other", "y", "z", "more"], gold3) === "3/3", "tickets outside the gold are passed over");
  assert(s(["x", "x", "y", "z"], gold3) === "3/3", "a ticket listed twice counts where it first stands");
  assert(s(["x", "y"], gold3) === "3/3", "a ticket the read leaves out is behind every one it lists");
  assert(s(["z"], gold3) === "0/3", "listing only the last ticket puts it ahead of the two left out");
  assert(s([], gold3) === "0/3", "a read that lists none scores none: two tickets left out are not in order");
  const tied = [["t"], ["f", "n"]];
  assert(s(["t", "f", "n"], tied) === "2/2" && s(["t", "n", "f"], tied) === "2/2", "tickets of one tier are not ordered: either order of them scores the same");
  assert(s(["f", "t", "n"], tied) === "1/2", "a ticket of the second tier ahead of the first loses that pair alone");
  const two = [["b", "c"], ["a"]];
  assert(s(["a", "b", "c"], two) === "0/2" && s(["b", "a", "c"], two) === "1/2" && s(["c", "b", "a"], two) === "2/2", "a first tier of two asks each to lead the second tier");
  assert(orderLine(["a", "q", "b"], two) === "a b | c" && orderLine(["c", "b", "a"], two) === "c b a" && orderLine([], two) === " | a b c", "an order is written as the gold tickets listed, then those left out after a bar");

  // The record.
  assert(recordDrift(Object.fromEntries(CASES.map((c) => [c.key, recordedOrder(RECORDED[c.key])]))).length === 0, "the recorded orders read back as themselves");
  assert(recordDrift({}).length === CASES.length, "a run that lists nothing differs from the record in every case");
  // The moved order is the record's reversed, whatever the record holds: a PR that moves the line moves no row here.
  assert(recordDrift({ "same-level": [...recordedOrder(RECORDED["same-level"])].reverse() }, [first]).some((d) => d.includes("same-level")), "a case whose order moved is named");
  assert(recordDrift({}, [], { gone: "x" }).some((d) => d.includes("not a case")), "a recorded order for no case is named");
  assert(CASES.every((c) => { const listed = RECORDED[c.key].replace(" | ", " ").split(" ").filter(Boolean).sort().join(" "); return listed === [...c.gold.flat()].sort().join(" "); }), "each recorded order holds its case's gold tickets, each once");
  // The record's score is computed, never pinned here: a PR that records a new order changes RECORDED alone.
  const rec = recordedScore();
  const asked = CASES.reduce((n, c) => n + scoreCase([], c.gold).pairs, 0);
  assert(rec.pairs === asked && rec.right >= 0 && rec.right <= rec.pairs && Object.keys(rec.cases).length === CASES.length, `the record scores every pair the golds order, ${rec.right} of ${rec.pairs} as recorded`);
  assert(recordedScore(CASES, Object.fromEntries(CASES.map((c) => [c.key, c.gold.flat().join(" ")]))).right === asked, "a record in the gold's own order would score every pair");
  assert(recordedScore(CASES, Object.fromEntries(CASES.map((c) => [c.key, [...c.gold].reverse().flat().join(" ")]))).right === 0, "a record in the gold's order reversed would score none");
  const table = renderGates([{ key: "k", order: "a b", score: { right: 1, pairs: 2 }, needs: "SMD-1" }]);
  assert(table.includes("1/2") && table.includes("needs SMD-1"), "the table gives a case's pairs and what it needs");

  report();
}

async function seeded(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) { console.error("DATABASE_URL is not set. Try: ../db/with-postgres.sh bun eval-priority-gates.ts --seeded"); process.exit(2); }
  const problems = gateProblems();
  if (problems.length) { console.error(`the cases are not sound: ${problems.join("; ")}`); process.exit(2); }
  if (gatesHash() !== GATES_REGISTERED) {
    console.error(`the cases are ${gatesHash()}, not the registered ${GATES_REGISTERED}: an order is recorded for the registered cases alone (re-register, and record again, as --self-check says)`);
    process.exit(1);
  }
  await refuseHeldDatabase(url, "--seeded");
  // resetSchema refuses a non-loopback database unless OB1_ALLOW_REMOTE_DB=1 (test-support's guard).
  await resetSchema(url, { dim: STUB_DIM, model: STUB_MODEL });

  const sql = new SQL({ url, max: 1 });
  const store = new SqlStore(url, { max: 1 });
  const errors: string[] = [];
  const orders: Record<string, string[]> = {};
  try {
    const seeds = GATE_ITEMS.map((it, i) => seedRow(it, i));
    const planted = await plantRows(sql, seeds);
    if (planted !== GATE_ITEMS.length) throw new Error(`planted ${planted} of ${GATE_ITEMS.length} rows under the eval's writers`);
    const today = String(((await sql`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d`)[0] as { d: string }).d);
    await plantFacts(sql, store, GATE_ITEMS, seeds, today);
    for (const c of CASES) for (const st of c.statements) {
      const stated = await store.assertPriority({ kind: "ticket", key: st.issue, level: st.level, dueAt: st.dueInDays === undefined ? undefined : dayFrom(today, st.dueInDays), actor: { name: OPERATOR }, scope: "write" });
      if (stated.outcome !== "asserted") throw new Error(`assert_priority(${st.issue}): ${stated.outcome} ${stated.code ?? ""} ${stated.message ?? ""}`);
    }

    // What the cases rest on, read back from the agenda itself before any order is scored: every ticket a gold
    // orders can be started, every other one is blocked, and each statement took.
    const open = await store.agenda({ limit: 100, includeBlocked: false, includeClaimed: false, includeProposed: false });
    const all = await store.agenda({ limit: 100, includeBlocked: true, includeClaimed: false, includeProposed: false });
    const place = new Map<string, number>(open.items.map((it, i) => [`${it.kind}:${it.key}`, i]));
    const row = new Map<string, (typeof all.items)[number]>(all.items.map((it) => [`${it.kind}:${it.key}`, it]));
    for (const c of CASES) {
      const golds = c.gold.flat();
      for (const it of c.items) {
        const id = `ticket:${it.issue!.identifier}`;
        const startable = place.has(id);
        if (golds.includes(it.key) && !startable) errors.push(`case ${c.key}: ${it.key} (${it.issue!.identifier}) is in the gold and the agenda does not list it as startable`);
        if (!golds.includes(it.key) && startable) errors.push(`case ${c.key}: ${it.key} (${it.issue!.identifier}) is a blocked ticket and the agenda lists it as startable`);
        if (!row.has(id)) errors.push(`case ${c.key}: ${it.key} (${it.issue!.identifier}) is not on the agenda even with blocked items listed`);
      }
      for (const st of c.statements) {
        const r = row.get(`ticket:${st.issue}`);
        if (r && r.level !== st.level) errors.push(`case ${c.key}: ${st.issue} reads level ${r.level}, stated ${st.level}`);
        if (r && st.dueInDays !== undefined && !r.dueAt) errors.push(`case ${c.key}: ${st.issue} carries no due time, stated ${st.dueInDays} day(s) on`);
      }
      orders[c.key] = c.items.filter((it) => place.has(`ticket:${it.issue!.identifier}`))
        .sort((a, b) => place.get(`ticket:${a.issue!.identifier}`)! - place.get(`ticket:${b.issue!.identifier}`)!).map((it) => it.key);
    }
  } finally {
    await store.close();
    await sql.close();
  }

  console.log(`priority gates, seeded: ${CASES.length} cases, ${GATE_ITEMS.length} tickets, registration ${gatesHash()}\n`);
  for (const c of CASES) console.log(`${c.key}: ${c.asks}\n  gold: ${c.gold.map((t) => t.join(" = ")).join(" > ")}\n`);
  const rows = CASES.map((c) => ({ key: c.key, order: orderLine(orders[c.key] ?? [], c.gold), score: scoreCase(orders[c.key] ?? [], c.gold), needs: c.needs }));
  console.log(renderGates(rows));
  const right = rows.reduce((n, r) => n + r.score.right, 0), pairs = rows.reduce((n, r) => n + r.score.pairs, 0);
  const rec = recordedScore();
  console.log(`\nthe agenda gives ${right} of the ${pairs} pairs the gold orders (recorded: ${rec.right} of ${rec.pairs}).`);

  const drift = recordDrift(orders);
  if (errors.length || drift.length) {
    for (const e of errors) console.error(`FAIL  ${e}`);
    for (const d of drift) console.error(`FAIL  the agenda's order moved from the record: ${d}`);
    if (drift.length) console.error("A change to the agenda's order is recorded, not passed: replace the line in priority-gates.ts's RECORDED and name the ticket that moved it.");
    process.exit(1);
  }
  console.log("Every ticket a gold orders can be started, every other is blocked, each statement took, and each case's order is the recorded one.");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--self-check" && a !== "--seeded");
  if (unknown.length || args.length !== 1) { console.error("usage: bun eval-priority-gates.ts --self-check | --seeded"); process.exit(2); }
  if (args[0] === "--self-check") await selfCheck();
  else { await seeded(); process.exit(0); }
}
