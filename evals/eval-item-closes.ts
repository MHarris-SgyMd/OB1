#!/usr/bin/env bun
/**
 * eval-item-closes.ts — which of a thought's to-dos does a settled part close? (SMD-3665 PR 4.)
 *
 * Row 12 of docs/subject-anchored-claims.md has an open item's proposed close read a settled part, "matched to its
 * item by a question of its own". This measures that question before anything proposes a close. The rules, the
 * population, the draw, the first wording and the sheet are evals/item-closes.ts's; this file runs them.
 *
 *   bun eval-item-closes.ts --self-check
 *       Every rule against hand-made parts, the first wording against its hash, and the registration's state.
 *       No database, no model.
 *
 *   bun eval-item-closes.ts --print-sql [counts]
 *       The SQL that lists the population, one JSON line a settled part (its pair's two thoughts and the item rows
 *       read from the thought that holds its statement), for a brain whose database only a container reaches:
 *         podman exec <postgres container> psql -U <user> -d <database> -At -c "<that SQL>" > ~/.cache/<dir>/parts.jsonl
 *       With `counts`: one JSON object of counts instead (items, parts and close proposals), which holds no text.
 *
 *   bun eval-item-closes.ts --describe <parts.jsonl>
 *       The frame's size and the lists' sizes, and how far words alone match a to-do to a statement. Counts only.
 *
 *   OB1_LLM_BASE_URL=http://127.0.0.1:11434/v1 OB1_LLM_LOCAL=1 OB1_JUDGE_MODEL=<writer> \
 *   bun eval-item-closes.ts --probe <parts.jsonl> --out <results.jsonl> [--limit n]
 *       The first wording, asked of the writer about every part that lists a to-do, in two arms (the part's two
 *       quotes alone; the pair as the pass renders it, then the same), each list holding up to three foils. One call
 *       a part an arm; --out is appended to and skips what it holds, so a stopped run resumes. The results hold no
 *       text: places, kinds and counts.
 *
 *   bun eval-item-closes.ts --score <results.jsonl>
 *       The probe's counts.
 *
 *   bun eval-item-closes.ts --split <parts.jsonl> --results <results.jsonl> --dir <dir>
 *   bun eval-item-closes.ts --sheet pilot|test --parts <parts.jsonl> --dir <dir>
 *       The split (ids only), then a sheet, its empty reply file and its key in <dir>. The test sheet is drawn only
 *       at the pinned registration; the pilot, which corrects the rules, before it.
 *
 *   bun eval-item-closes.ts --rules
 *       The marking rules, as a reader is given them.
 *
 *   bun eval-item-closes.ts --compare <empty reply> <reader 1's reply> <reader 2's reply>
 *       Two readers' marks on one sheet: counts, agreement, kappa and the lines they differ on.
 *
 * The parts file, the sheets and the reply files hold the brain's text or what a reader says of it: every one is
 * refused inside a git work tree. The results file and the split hold ids and counts.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createAssert } from "../db/test-support.ts";
import { CONTENT_LIMIT_CHARS } from "../server-portable/consolidate.ts";
import { pairContext } from "../server-portable/consolidate-decide.ts";
import { resolveEmbedConfig, type EmbedEnv } from "../server-portable/embed.ts";
import { MAX_PROPOSED_PER_CAPTURE } from "../server-portable/action-item-texts.ts";
import { outsideRepo } from "./eval-inferred-priority.ts";
import { chat, sideOf, type MPairLine } from "./eval-mediated-pairs.ts";
import {
  ARMS, BAR, closedByPart, closedEither, closedParts, closeMessages, compareReplies, CONVENTIONS, DRAW, drawSplit, foilPool, FOILS, frameOf, HEAD_PAIR, HEAD_QUOTES, holderOf, identityOf,
  kappa, listFor, markAllowed, overlap, parseCloses, parseReply, PARTS_SQL, probePromptSha, probeReport, registeredSection, registrationHash, renderRules, renderSheet, seeded, sheetOrder,
  shuffled, TODO_MARKS, todosOf, weightB, type Arm, type Framed, type PartLine, type ProbeLine, type Side, type Split,
} from "./item-closes.ts";

/** The registration the test sheet is drawn at. Null until the pilot has corrected the rules and the bar is fixed (SMD-3665). */
const REGISTERED: string | null = null;
/** The first wording, as the probe of 2026-12-20 asked it: its results carry this hash. */
const PROBE_PROMPT = "69156f5aeae9a0e73bf64f1d9760400fbc2c898d97a1493cd679c6fc664ac469";

/** Counts with no text, for a brain's size before anything is drawn: items by status and opener, parts by group, status and word, and the close proposals there are. */
const COUNTS_SQL = `SELECT json_build_object(
  'items', (SELECT COALESCE(json_object_agg(status, n), '{}'::json) FROM (SELECT status, count(*) AS n FROM open_items GROUP BY 1) x),
  'items_by_opener', (SELECT COALESCE(json_agg(json_build_object('opener', who, 'items', n, 'origin_gone', gone)), '[]'::json) FROM (
     SELECT opened_by_name AS who, count(*) AS n, count(*) FILTER (WHERE origin_thought_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.id = origin_thought_id)) AS gone
       FROM open_items GROUP BY 1 ORDER BY 2 DESC LIMIT 12) x),
  'item_origin_thoughts', (SELECT count(DISTINCT origin_thought_id) FROM open_items),
  'parts', (SELECT COALESCE(json_agg(json_build_object('group', word_group, 'status', status, 'parts', n)), '[]'::json) FROM (SELECT word_group, status, count(*) AS n FROM settled_parts GROUP BY 1, 2 ORDER BY 1, 2) x),
  'parts_by_word', (SELECT COALESCE(json_object_agg(word, n), '{}'::json) FROM (SELECT word, count(*) AS n FROM settled_parts GROUP BY 1) x),
  'thoughts_listing_action_items', (SELECT count(*) FROM thoughts WHERE CASE WHEN jsonb_typeof(metadata->'action_items') = 'array' THEN jsonb_array_length(metadata->'action_items') ELSE 0 END > 0),
  'close_proposals', (SELECT COALESCE(json_agg(json_build_object('to', status, 'decision', decision, 'proposals', n)), '[]'::json) FROM (SELECT status, decision, count(*) AS n FROM open_item_close_proposals GROUP BY 1, 2) x))::text`;

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith("--") ? args[i + 1] : undefined;
};

const readJsonl = <T>(path: string): T[] => readFileSync(path, "utf8").split("\n").filter((l) => l.trim().startsWith("{")).map((l) => JSON.parse(l) as T);
/** The population's lines, each time stamp read as the instant it is (psql prints one with its zone's offset). */
const readParts = (path: string): PartLine[] => {
  const iso = (s: Side): Side => ({ ...s, created_at: new Date(s.created_at).toISOString() });
  return readJsonl<PartLine>(outsideRepo(path, "the parts file")).map((l) => ({ ...l, older: iso(l.older), newer: iso(l.newer), rows: l.rows ?? [] }));
};
const putPrivate = (dir: string, name: string, text: string): string => {
  const d = outsideRepo(join(dir, name), "a sheet's file");
  mkdirSync(dirname(d), { recursive: true, mode: 0o700 });
  if (existsSync(d)) throw new Error(`${d} is there already: a sheet is drawn once`);
  writeFileSync(d, text, { mode: 0o600 });
  chmodSync(d, 0o600);
  return d;
};
/** Refuse a step that only the pinned registration may take. */
function refuseUnpinned(step: string, pinned: string | null = REGISTERED): void {
  if (pinned === null) throw new Error(`the registration is not pinned yet (${registrationHash()} now): ${step} only once the pilot has corrected the rules and the bar is fixed`);
  if (registrationHash() !== pinned) throw new Error(`the registration is ${registrationHash()}, not the pinned ${pinned}: ${step} only at the pinned registration`);
}

// ── --describe ────────────────────────────────────────────────────────────────

function describeLines(lines: readonly PartLine[]): string[] {
  const listing = lines.filter((l) => todosOf(l).length > 0), frame = frameOf(lines);
  const bins = (xs: number[]) => `one: ${xs.filter((x) => x === 1).length}, two to five: ${xs.filter((x) => x >= 2 && x <= 5).length}, six or more: ${xs.filter((x) => x >= 6).length}`;
  const best = frame.map((f) => Math.max(...f.todos.map((t) => overlap(t.text, f.line.part.statement))));
  return [
    `parts: ${lines.length}; whose holding thought lists a to-do: ${listing.length} (${frame.length} done_or_settled, the frame; ${listing.length - frame.length} of the other group) on ${new Set(listing.map((l) => holderOf(l).id)).size} holding thoughts`,
    `the frame's to-dos a part: ${bins(frame.map((f) => f.todos.length))}; ${frame.reduce((a, f) => a + f.todos.length, 0)} (part, to-do) pairs, ${frame.reduce((a, f) => a + f.todos.filter((t) => t.row !== null).length, 0)} of them with an item row already`,
    `the best to-do's words found in the part's statement: six in ten or more on ${best.filter((b) => b >= 0.6).length} parts, three to six in ten on ${best.filter((b) => b >= 0.3 && b < 0.6).length}, fewer on ${best.filter((b) => b < 0.3).length}`,
    `a side longer than the pass's ${CONTENT_LIMIT_CHARS.toLocaleString("en-US")} characters: ${frame.filter((f) => f.line.older.content.length > CONTENT_LIMIT_CHARS || f.line.newer.content.length > CONTENT_LIMIT_CHARS).length} of the frame's parts`,
  ];
}

// ── --probe ───────────────────────────────────────────────────────────────────

/** A part's pair as eval-mediated-pairs.ts's chat reads one: both thoughts pass the egress gate before either arm is asked. */
const pairOf = (l: PartLine): MPairLine => {
  const row = (t: Side) => ({ id: t.id, content: t.content, createdAt: t.created_at, metadata: t.metadata ?? {} });
  return { pair: l.part.id, older: row(l.older), newer: row(l.newer) };
};

/** One part's answer in one arm, as the results file keeps it. */
function probeLine(l: PartLine, arm: Arm, order: number, list: ReturnType<typeof listFor>, raw: string, ms: number, model: string, promptChars: number): ProbeLine {
  const a = parseCloses(raw, list.length);
  return {
    part: l.part.id, group: l.part.group, word: l.part.word, part_status: l.part.status, arm, order, ms: Math.round(ms), prompt_sha: probePromptSha(), model, prompt_chars: promptChars,
    cut: l.older.content.length > CONTENT_LIMIT_CHARS || l.newer.content.length > CONTENT_LIMIT_CHARS, malformed: a.malformed, bad: a.bad,
    listed: list.map((x, at) => ({ at: at + 1, kind: x.kind, row: x.row, overlap: overlap(x.text, l.part.statement) })),
    closes: a.closes.map((c) => ({ at: c.at, kind: list[c.at - 1].kind, status: c.status })),
  };
}

async function probe(partsPath: string, out: string, limit: number | undefined): Promise<void> {
  const all = readParts(partsPath), pool = foilPool(all);
  const asked = all.filter((l) => todosOf(l).length > 0), take = limit === undefined ? asked : asked.slice(0, limit);
  const cfg = resolveEmbedConfig(process.env as EmbedEnv);
  const done = new Set(existsSync(out) ? readJsonl<ProbeLine>(out).map((r) => `${r.part} ${r.arm}`) : []);
  console.error(`  the first wording (${probePromptSha().slice(0, 12)}), ${cfg.judgeModel} via ${cfg.chat.base}: ${take.length} parts in two arms, ${done.size} part-arms already in ${out}`);
  let failed = 0;
  for (const [i, l] of take.entries()) {
    const list = listFor(l, pool);
    const order: Arm[] = i % 2 === 0 ? ["quotes", "pair"] : ["pair", "quotes"];
    for (const arm of order) {
      if (done.has(`${l.part.id} ${arm}`)) continue;
      const pair = pairOf(l);
      const messages = closeMessages(arm, l.part, list, arm === "pair" ? pairContext({ older: sideOf(pair.older), newer: sideOf(pair.newer) }) : "");
      try {
        const a = await chat(cfg, pair, messages);
        const line = probeLine(l, arm, order.indexOf(arm), list, a.raw, a.ms, cfg.judgeModel, messages[0].content.length);
        appendFileSync(out, JSON.stringify(line) + "\n", { mode: 0o600 });
        console.error(`  ${String(i + 1).padStart(3)}/${take.length} ${arm.padEnd(6)} ${String(Math.round(a.ms / 1000)).padStart(4)} s  closes ${line.closes.filter((c) => c.kind === "real").length} of its own ${list.filter((x) => x.kind === "real").length}, ${line.closes.filter((c) => c.kind === "foil").length} of ${list.filter((x) => x.kind === "foil").length} foils${line.malformed ? " (unparsed)" : ""}`);
      } catch (e) {
        failed++;
        console.error(`  ${String(i + 1).padStart(3)}/${take.length} ${arm.padEnd(6)} FAILED: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    }
  }
  console.error(`  ${failed} call(s) failed this run; ask again to fill them`);
  if (failed) process.exitCode = 1;
}

// ── --split and --sheet ───────────────────────────────────────────────────────

function split(partsPath: string, resultsPath: string, dir: string): void {
  const frame = frameOf(readParts(partsPath)), rows = readJsonl<ProbeLine>(resultsPath);
  const asked = new Set(rows.map((r) => r.part)), s = drawSplit(frame, closedParts(rows));
  putPrivate(dir, "split.json", JSON.stringify({ registration: registrationHash(), ...s }, null, 1) + "\n");
  const w = weightB(s);
  console.log(`frame: ${frame.length} done_or_settled parts (${frame.filter((f) => asked.has(f.line.part.id)).length} of them asked by the first wording); dev ${s.dev.length}, test ${s.test.length}`);
  console.log(`test strata: A ${s.a.length} (the first wording closed one of its own to-dos), B ${s.b.length}; the sheet takes all of A and ${s.sheet.length - s.a.length} of B (each standing for ${w === null ? "n/a" : w.toFixed(2)})`);
  console.log(`pilot: ${s.pilot.length} development parts`);
}

function sheet(mode: "pilot" | "test", partsPath: string, dir: string): void {
  if (mode === "test") refuseUnpinned("the test sheet is drawn");
  const s = JSON.parse(readFileSync(outsideRepo(join(dir, "split.json"), "the split"), "utf8")) as Split;
  const byId = new Map(frameOf(readParts(partsPath)).map((f) => [f.identity, f]));
  const want = mode === "pilot" ? s.pilot : s.sheet;
  const picked = sheetOrder(mode, want.filter((id) => byId.has(id))).map((id) => byId.get(id)!);
  const r = renderSheet(mode, picked, CONTENT_LIMIT_CHARS);
  putPrivate(dir, `${mode}.md`, r.md);
  putPrivate(dir, `${mode}-reply.txt`, r.reply);
  putPrivate(dir, `${mode}-key.json`, JSON.stringify(r.key, null, 1) + "\n");
  console.log(`${mode} sheet: ${picked.length} parts, ${r.todos} to-dos, ${r.chars.toLocaleString("en-US")} characters of thought text to read at most; ${want.length - picked.length} of the drawn parts are not in this export`);
}

// ── --self-check ──────────────────────────────────────────────────────────────

function selfCheck(): void {
  const { assert, report } = createAssert();
  const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const side = (n: number, content: string, items?: unknown): Side => ({ id: id(n), content, created_at: "2026-01-01T00:00:00.000Z", metadata: items === undefined ? {} : { action_items: items } });
  const line = (n: number, older: Side, newer: Side, statement: string, o: Partial<PartLine["part"]> = {}, rows: PartLine["rows"] = []): PartLine =>
    ({ part: { id: id(900 + n), group: "done_or_settled", word: "resolves", status: "pending", holder: "older", statement, shown_by: "it is done", ...o }, older, newer, rows });

  // The registration.
  assert(REGISTERED === null && BAR === null, "the registration is not pinned and the bar not fixed yet: both are set after the pilot, in one change, before the test sheet is drawn");
  let refused = "";
  try { refuseUnpinned("the test sheet is drawn"); } catch (e) { refused = String((e as Error).message); }
  assert(/not pinned yet/.test(refused), "a step that needs the pinned registration is refused while there is none");
  try { refused = ""; refuseUnpinned("x", "0000000000000000"); } catch (e) { refused = String((e as Error).message); }
  assert(/not the pinned 0000000000000000/.test(refused), "and at a registration other than the pinned one");
  const src = readFileSync(new URL("./item-closes.ts", import.meta.url), "utf8");
  assert(registrationHash(src) === registrationHash() && registrationHash(src.replace("dev: 20", "dev: 21")) !== registrationHash(), "the registration's hash reads the registered section, and moves with the draw");
  assert(registrationHash(src + "\n// a line after the section") === registrationHash() && registeredSection(src).includes("CONVENTIONS") && registeredSection(src).includes("PARTS_SQL") && !registeredSection(src).includes("PROBE_RULES"),
    "the section holds the conventions and the population's SQL, and not the first wording: a later wording is a change outside it until one is registered");
  assert(DRAW.dev === 20 && DRAW.sheet === 40 && DRAW.pilot === 8 && CONVENTIONS.length === 10 && FOILS === 3, "the draw is 20 development parts, a sheet of 40 and a pilot of 8; ten edge cases; three foils a list");
  assert(/settled_parts/.test(PARTS_SQL) && /open_items/.test(PARTS_SQL) && /ORDER BY s\.judged_at, s\.id/.test(PARTS_SQL) && !/;/.test(PARTS_SQL) && /open_item_close_proposals/.test(COUNTS_SQL) && !/content|statement|shown_by|'text'/.test(COUNTS_SQL),
    "the population's SQL is one statement over the parts, in a fixed order; the counts' SQL selects no text");

  // The to-dos: a capture's own rule.
  const dupes = side(1, "older one", ["  Renew the  passport ", "renew the passport", 5, "", "x".repeat(1001), "call the dentist"]);
  const l1 = line(1, dupes, side(2, "newer one"), "I need to renew the passport", {}, [{ text: "RENEW THE PASSPORT", status: "open" }]);
  assert(JSON.stringify(todosOf(l1)) === JSON.stringify([{ text: "Renew the passport", row: "open" }, { text: "call the dentist", row: null }]),
    "a part's to-dos are its holding thought's action items as a capture proposes them (cleaned, distinct case aside, a non-string and an overlong one passed over), each with its item row's status, matched case aside");
  assert(todosOf(line(2, side(3, "o", Array.from({ length: 30 }, (_, i) => `todo ${i}`)), side(4, "n"), "s")).length === MAX_PROPOSED_PER_CAPTURE && todosOf(line(3, side(5, "o", null), side(6, "n"), "s")).length === 0 && todosOf(line(4, side(7, "o"), side(8, "n", ["in the newer"]), "s")).length === 0,
    "at most a capture's twenty; a null list and a list on the other thought give none");
  assert(todosOf(line(5, side(9, "o"), side(10, "n", ["held by the newer"]), "s", { holder: "newer" })).length === 1, "a statement held by the newer thought reads the newer thought's list");

  // The frame and the split.
  const mk = (n: number, group = "done_or_settled", items: unknown = [`todo of ${n}`]) => line(n, side(100 + n, `older ${n}`, items), side(200 + n, `newer ${n}`), `statement ${n}`, { group });
  const lines = [...Array.from({ length: 12 }, (_, i) => mk(i + 1)), mk(13, "no_longer_holds"), mk(14, "done_or_settled", [])];
  const frame = frameOf(lines);
  assert(frame.length === 12 && frame.every((f, i) => i === 0 || frame[i - 1].key < f.key) && frame.some((f, i) => f.line !== lines[i]), "the frame is the done-or-settled parts that list a to-do, in the order of their identity's hash, which is not the order given");
  assert(identityOf({ ...lines[0], part: { ...lines[0].part, id: id(999) } }) === identityOf(lines[0]) && identityOf({ ...lines[0], part: { ...lines[0].part, statement: "another" } }) !== identityOf(lines[0]),
    "a part's identity outlasts its id (an undecided part is a new row when judged again) and is its statement's");
  const closed = new Set([frame[0], frame[1], frame[5], frame[6], frame[7]].map((f) => f.line.part.id));
  const s = drawSplit(frame, closed, { dev: 4, sheet: 6, pilot: 2 });
  assert(s.dev.length === 4 && s.test.length === 8 && s.dev.join() === frame.slice(0, 4).map((f) => f.identity).join(), "development is the frame's first parts, the test the rest");
  assert(s.a.length === 3 && s.b.length === 5 && s.sheet.length === 6 && s.a.every((x) => s.sheet.includes(x)) && s.sheet.slice(3).join() === s.b.slice(0, 3).join() && weightB(s) === 5 / 3,
    "stratum A is the test parts the first wording closed a to-do on; the sheet is all of A and then B in order, and one of B's on it stands for B's size over those taken");
  assert(s.pilot.length === 2 && closed.has(frame.find((f) => f.identity === s.pilot[0])!.line.part.id) && !closed.has(frame.find((f) => f.identity === s.pilot[1])!.line.part.id), "the pilot is half development parts it closed on and half it did not");
  assert(drawSplit(frame, new Set(), { dev: 4, sheet: 6, pilot: 2 }).pilot.length === 2 && drawSplit(frame, new Set(frame.map((f) => f.line.part.id)), { dev: 4, sheet: 6, pilot: 2 }).pilot.length === 2 && weightB(drawSplit(frame, new Set(frame.map((f) => f.line.part.id)), { dev: 4, sheet: 6, pilot: 2 })) === null,
    "a pilot short of one kind is made up from the other; a sheet that takes none of B gives B no weight");
  assert(sheetOrder("test", s.sheet).length === 6 && sheetOrder("test", s.sheet).join() !== s.sheet.join() && sheetOrder("test", s.sheet).join() === sheetOrder("test", [...s.sheet].reverse()).join() && sheetOrder("pilot", s.sheet).join() !== sheetOrder("test", s.sheet).join(),
    "a sheet's order is its own hash's: not the strata's, the same whatever order it is given, and another for the pilot");

  // The first wording, its list and its answer.
  assert(probePromptSha() === PROBE_PROMPT, `the first wording is the one the probe of 2026-12-20 asked (${probePromptSha().slice(0, 12)}): a change to it is another wording, with a hash of its own`);
  const pool = foilPool(lines);
  assert(pool.size === 13 && !pool.has(id(114)), "the foil pool is every holding thought that lists a to-do, the other group's included");
  const list = listFor(lines[0], pool), again = listFor(lines[0], pool);
  assert(JSON.stringify(list) === JSON.stringify(again) && list.filter((x) => x.kind === "real").length === 1 && list.filter((x) => x.kind === "foil").length === FOILS && !list.some((x) => x.kind === "foil" && x.text === "todo of 1"),
    "a part's list is its own to-dos and three foils, the same each time it is made");
  assert(JSON.stringify(listFor({ ...lines[0], part: { ...lines[0].part, id: id(998) } }, pool)) !== JSON.stringify(list), "and shuffled by the part's id");
  const twin = line(20, side(120, "older 20", ["todo of 1", "its own"]), lines[0].older, "s");
  assert(!listFor(twin, new Map([...pool, [id(120), ["todo of 1", "its own"]]])).some((x) => x.kind === "foil" && (x.text === "todo of 1")), "a foil never repeats one of the part's own to-dos, nor comes from either thought of its pair");
  assert(JSON.stringify(shuffled([1, 2, 3, 4, 5], seeded("a"))) === JSON.stringify(shuffled([1, 2, 3, 4, 5], seeded("a"))) && JSON.stringify(shuffled([1, 2, 3, 4, 5, 6, 7, 8], seeded("a"))) !== JSON.stringify(shuffled([1, 2, 3, 4, 5, 6, 7, 8], seeded("b"))), "the shuffle is its seed's");
  const q = closeMessages("quotes", lines[0].part, list, "")[0].content, p = closeMessages("pair", lines[0].part, list, "THE-PAIR")[0].content;
  assert(q.startsWith(HEAD_QUOTES) && !q.includes("THE-PAIR") && p.startsWith(HEAD_PAIR + "THE-PAIR") && [q, p].every((m) => m.includes("<statement>\nstatement 1\n</statement>") && m.includes("<shown_by>\nit is done\n</shown_by>") && list.every((x, i) => m.includes(`${i + 1}. ${x.text}`))),
    "both arms show the statement, the showing words and the numbered list; the pair arm alone shows the two thoughts first");
  const a = parseCloses('{"closes":[{"item":1,"status":"done"},{"item":"2","status":"dropped"},{"item":2,"status":"done"},{"item":9,"status":"done"},{"item":3,"status":"maybe"},{"item":1.5,"status":"done"}]}', 4);
  assert(!a.malformed && JSON.stringify(a.closes) === JSON.stringify([{ at: 1, status: "done" }, { at: 2, status: "dropped" }]) && a.bad === 4, "an answer's closes are read by place, each once; a place out of the list, a status that is neither, a fraction and a repeat are counted and dropped");
  assert(parseCloses("no json here", 4).malformed && parseCloses('{"closes":"none"}', 4).malformed && !parseCloses('{"closes":[]}', 4).malformed, "prose and a list that is none are unparsed; an empty list is an answer");
  assert(overlap("renew the passport before travel", "I need to renew the passport before travel in March") === 1 && overlap("write quarterly report soon", "the quarterly report is pending") === 0.5 && overlap("zzzz yyyy", "nothing alike") === 0 && overlap("a b c", "a b c") === 0,
    "the overlap is the share of a to-do's words of four letters or more that the statement holds");
  const row = probeLine(lines[0], "pair", 1, list, JSON.stringify({ closes: [{ item: list.findIndex((x) => x.kind === "real") + 1, status: "done" }, { item: list.findIndex((x) => x.kind === "foil") + 1, status: "dropped" }] }), 1234.4, "m", 99);
  assert(row.closes.length === 2 && row.closes.some((c) => c.kind === "real" && c.status === "done") && row.closes.some((c) => c.kind === "foil") && row.listed.length === list.length && row.ms === 1234 && !JSON.stringify(row).includes("todo of") && !JSON.stringify(row).includes("statement 1"),
    "a result's line says what was closed by place and kind, and holds none of the text");
  const other: ProbeLine = { ...row, arm: "quotes", closes: [] };
  const rep = probeReport([row, other]);
  assert(closedParts([row, other]).size === 1 && closedParts([other]).size === 0 && rep.some((x) => /pair\s+1 parts asked/.test(x)) && rep.some((x) => x.includes("foils: 1 closed of 3 listed")) && rep.some((x) => x.includes("pair alone on 1")),
    "the report counts each arm's closes of its own to-dos and of foils, and where one arm closes and the other does not");

  // The sheet, its reply file and two readers.
  const picked = sheetOrder("pilot", s.pilot).map((x) => frame.find((f) => f.identity === x)!);
  const long: Framed = { ...picked[0], line: { ...picked[0].line, older: { ...picked[0].line.older, content: "y".repeat(50) + "```" + "z".repeat(50) } } };
  const sh = renderSheet("pilot", [long, picked[1]], 60);
  assert(sh.key.length === 2 && sh.key[0].n === "01" && sh.todos === 2 && sh.md.includes("shown to 60 as the pass shows it") && !sh.md.includes("z".repeat(11)) && !JSON.stringify(sh.key).includes("todo of") && !sh.reply.includes("todo of"),
    "a sheet shows each thought to the pass's limit; its key and its reply file hold no text");
  const empty = parseReply(sh.reply);
  assert(empty.problems.length === 0 && [...empty.marks.keys()].join() === "01,01.1,02,02.1" && [...empty.marks.values()].every((m) => m.mark === ""), "the empty reply file reads back as the sheet's lines, unmarked");
  const r1 = parseReply("01 | ok\n01.1 | P | NOTE-TEXT | with a bar\n02 | no\n02.1 | -\n"), r2 = parseReply("01 | ok\n01.1 | e\n02 | ok\n02.1 | n\n02.1 | p\nnot a line | x\n");
  assert(r1.marks.get("01.1")!.mark === "p" && r1.marks.get("01.1")!.note && !r1.marks.get("02.1")!.note && r2.problems.length === 2, "a mark is read case aside, a note is whatever follows a second bar, and a line that is none of the sheet's or is there twice is a problem");
  assert(markAllowed("01", "ok") && !markAllowed("01", "p") && markAllowed("01.1", "px") && markAllowed("01.1", "n") && !markAllowed("01.1", "ok") && Object.keys(TODO_MARKS).length === 7, "a part's marks and a to-do's are each their own");
  assert(closedEither("-") === "not closed" && closedEither("n") === "not closed" && closedEither("e") === "closed" && closedEither("px") === "closed" && closedByPart("px") === "p" && closedByPart("e") === "not p" && closedByPart("?") === "?", "a to-do's mark is read two ways: closed at all, and closed by the part's own words");
  assert(kappa([["a", "a"], ["b", "b"], ["a", "b"], ["b", "a"]]) === 0 && kappa([["a", "a"], ["b", "b"]]) === 1 && kappa([["a", "a"]]) === 1 && Number.isNaN(kappa([])) && Math.abs(kappa([["a", "a"], ["a", "a"], ["b", "b"], ["a", "b"]]) - 0.5) < 1e-9, "kappa is chance-corrected agreement");
  const cmp = compareReplies([...empty.marks.keys()], r1, r2);
  assert(cmp.some((x) => x.startsWith("the part (ok / no / ?): agree on 1 of 2") && x.endsWith("differ on: 02")) && cmp.some((x) => x.includes("closed by the part's own words (p) against not: agree on 1 of 2") && x.endsWith("differ on: 01.1")) && cmp.some((x) => x.includes("1 × p / e")) && !cmp.join("\n").includes("NOTE-TEXT"),
    "two readers are compared line by line, with the lines they differ on and no note's text");

  // What a reader is given, and where the private files may not be.
  const rules = renderRules();
  assert(CONVENTIONS.every((c, i) => rules.includes(`${i + 1}. ${c}`)) && Object.keys(TODO_MARKS).every((k) => rules.includes(`| \`${k}\` |`)) && rules.includes("strike the line"), "the rules a reader is given are the registered criterion, marks and edge cases");
  let inside = "";
  try { outsideRepo(new URL("./parts.jsonl", import.meta.url).pathname, "the parts file"); } catch (e) { inside = String((e as Error).message); }
  assert(/inside the git work tree/.test(inside), "a private file inside a git work tree is refused");
  const tmp = mkdtempSync(join(tmpdir(), "item-closes-"));
  try {
    const f = putPrivate(tmp, "pilot.md", "x");
    let twice = "";
    try { putPrivate(tmp, "pilot.md", "y"); } catch (e) { twice = String((e as Error).message); }
    assert(readFileSync(f, "utf8") === "x" && /there already/.test(twice), "a sheet's file is written once, and a second draw does not overwrite it");
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  assert(ARMS.join() === "quotes,pair", "the two arms are the quotes alone and the pair");
  report();
}

// ── Main ──────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  if (args.includes("--self-check")) selfCheck();
  else if (args.includes("--print-sql")) console.log((flag("print-sql") === "counts" ? COUNTS_SQL : PARTS_SQL).replace(/\s+/g, " "));
  else if (args.includes("--rules")) console.log(renderRules());
  else if (flag("describe")) for (const l of describeLines(readParts(flag("describe")!))) console.log(l);
  else if (flag("probe")) {
    if (!flag("out")) throw new Error("--probe <parts.jsonl> needs --out <results.jsonl>");
    await probe(flag("probe")!, flag("out")!, flag("limit") === undefined ? undefined : Number(flag("limit")));
  } else if (flag("score")) for (const l of probeReport(readJsonl<ProbeLine>(flag("score")!))) console.log(l);
  else if (flag("split")) {
    if (!flag("results") || !flag("dir")) throw new Error("--split <parts.jsonl> needs --results <results.jsonl> and --dir <dir>");
    split(flag("split")!, flag("results")!, flag("dir")!);
  } else if (flag("sheet")) {
    const mode = flag("sheet");
    if ((mode !== "pilot" && mode !== "test") || !flag("parts") || !flag("dir")) throw new Error("--sheet pilot|test needs --parts <parts.jsonl> and --dir <dir>");
    sheet(mode, flag("parts")!, flag("dir")!);
  } else if (flag("compare")) {
    const i = args.indexOf("--compare"), [t, a, b] = args.slice(i + 1, i + 4);
    if (!t || !a || !b) throw new Error("--compare <empty reply> <reader 1's reply> <reader 2's reply>");
    const read = (p: string) => parseReply(readFileSync(outsideRepo(p, "a reply file"), "utf8"));
    for (const l of compareReplies([...read(t).marks.keys()], read(a), read(b))) console.log(l);
  } else throw new Error("one of --self-check, --print-sql, --rules, --describe, --probe, --score, --split, --sheet, --compare (see this file's head)");
}
