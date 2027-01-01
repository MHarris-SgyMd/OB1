#!/usr/bin/env bun
/**
 * test-outage-notice.ts — the coordinator's outage notice (db/outage-notice.ts,
 * SMD-5704), hermetic: no Postgres, no model, no network.
 *
 * The setting's reading; what the heartbeat rows say (a pass waiting, every
 * pass that waited back, or neither), read through brain-info.ts's own parser
 * from rows as the passes stamp them, their marks included; the count, one
 * read at a time: a pause shorter than the set time opens nothing, a wait
 * past it opens one item once, and the passes back close it once; the stored
 * value read back; the item's words within open_item's bound; and the watch:
 * one read at a time, a failure said once.
 *
 * The transaction itself (the row's lock, open_item, set_item_status) and the
 * marks as a real stamper and a real scheduler write them run against
 * Postgres in db/test-live.ts [37], [37b] and [38].
 */
import { parseHeartbeats, type WorkerHeartbeat } from "../server-portable/brain-info.ts";
import { CLEAR_S, DEFAULT_NOTICE_MINUTES, FORGET_S, GIVE_UP_S, NOTICE_SETTING, closeReason, giveUpReason, noOutage, noticeSeconds, openText, parseNotice, passesOf, seen, step, watchOutages, type NoticeState, type Seen, type TickResult } from "./outage-notice.ts";
import { COORDINATOR_OWN } from "./coordinator.ts";
import { createAssert, type BooleanAssert } from "./test-support.ts";

const { assert, report } = createAssert();
const ok: BooleanAssert = assert;

// ---------------------------------------------------------------------------
// The setting.
// ---------------------------------------------------------------------------
{
  ok(DEFAULT_NOTICE_MINUTES === 15 && noticeSeconds(undefined).seconds === 900 && noticeSeconds("  ").seconds === 900 && noticeSeconds(undefined).line === undefined, "unset or blank: 15 minutes, and nothing said");
  ok(noticeSeconds("5").seconds === 300 && noticeSeconds(" 1440 ").seconds === 86_400 && noticeSeconds("007").seconds === 420 && noticeSeconds("5").line === undefined, "whole minutes, 1 to a day, are taken as written");
  const off = noticeSeconds("0");
  ok(off.seconds === null && /is 0, so a pass waiting .* opens no item$/.test(off.line ?? "") && noticeSeconds("00").seconds === null, `0 opens no item, and says so (${off.line})`);
  for (const bad of ["1441", "-5", "1.5", "15m", "off", "99999"]) {
    const r = noticeSeconds(bad);
    ok(r.seconds === 900 && /is not whole minutes from 0 to 1440, so the default stands: 15$/.test(r.line ?? ""), `${JSON.stringify(bad)} is not taken: the default stands, and that is said`);
  }
  ok(COORDINATOR_OWN.includes(NOTICE_SETTING) && NOTICE_SETTING === "OB1_OUTAGE_NOTICE_MINUTES", "the setting is the coordinator's own, handed to no pass");
}

// ---------------------------------------------------------------------------
// What the rows say. Each row as its pass stamps it, read by brain_info's parser.
// ---------------------------------------------------------------------------
const NOW = "2026-12-28T19:30:00.000Z";
const beat = (key: string, value: Record<string, unknown>, ageS = 5): WorkerHeartbeat => {
  // A follower's row carries its job, which its key is made of (pass-stamp.ts's stampKey); the scheduler's has none.
  const job = key.split(":").length > 2 ? { job: key.slice("heartbeat:".length) } : {};
  const { heartbeats } = parseHeartbeats([{ key, value: JSON.stringify({ v: 1, ...job, every_s: 60, running: true, outcome: null, ...value }), at: NOW, age_s: ageS }]);
  if (heartbeats.length !== 1) throw new Error(`the row for ${key} was not read: ${JSON.stringify(value)}`);
  return heartbeats[0];
};
const kinds = (s: Seen): string => (s.kind === "waiting" ? `waiting ${s.waiters.map((w) => `${w.pass}@${w.at}@${w.key}`).join(",")}` : s.kind);
const SLEEP = "heartbeat:sleep", CONS = "heartbeat:consolidate:qwen@p4", EXTR = "heartbeat:extract:qwen@p2";
const T1 = "2026-12-28T19:10:00.000Z", T2 = "2026-12-28T19:29:00.000Z";
{
  const asleep = { slept: { from: "2026-12-28T19:00:00.000Z", to: null } };
  const one = seen([beat(SLEEP, { ...asleep, waiting: ["consolidate"], waitRun: "0a1b2c3d", answered: { extract: T2, consolidate: T1 } })], []);
  ok(kinds(one) === `waiting consolidate@start@${SLEEP}` && one.kind === "waiting" && one.waiters[0].run === "0a1b2c3d" && one.waiters[0].answered === T1,
    "the scheduler's row with a pass waiting at its start: that pass waits, with the row's mark of its stamper and of that pass's last answer");
  ok(kinds(seen([beat(SLEEP, { ...asleep, waiting: ["extract"], waitingMidPass: ["consolidate", "reembed"] })], [])) === `waiting extract@start@${SLEEP},consolidate@mid-pass@${SLEEP},reembed@mid-pass@${SLEEP}`,
    "waits at a start and mid-pass on one row: each named with where it waits");
  const bare = seen([beat(CONS, { waitingMidPass: ["consolidate"] }), beat(EXTR, {})], []);
  ok(kinds(bare) === `waiting consolidate@mid-pass@${CONS}` && bare.kind === "waiting" && bare.waiters[0].run === null && bare.waiters[0].answered === null, "a follower waiting mid-pass beside one that runs: a pass waits; a row with no marks has none");
  ok(kinds(seen([beat(SLEEP, { ...asleep, waiting: ["consolidate"], paused: { since: "2026-12-28T19:29:00.000Z" } })], [])).startsWith("waiting "), "a wait going on under a live call's pause is still a wait");
  ok(kinds(seen([beat(SLEEP, { ...asleep, waiting: ["consolidate"] }, 200)], [])) === "none", "a row gone stale says no pass waits: its worker is gone");
  ok(kinds(seen([beat(CONS, { waitingMidPass: ["consolidate"], ended: true, running: false })], [])) === "none", "nor does an ended row");
  ok(kinds(seen([beat(SLEEP, asleep), beat(EXTR, {})], [])) === "none" && kinds(seen([], [])) === "none", "with no outage in hand, rows that wait on nothing say nothing");

  // Back: each pass that waited, by whether its row's marks are other than the ones it had waiting.
  const w = [{ pass: "consolidate", key: SLEEP, run: "0a1b2c3d", answered: T1 }];
  const row = (v: Record<string, unknown>, ageS?: number) => [beat(SLEEP, { ...asleep, waitRun: "0a1b2c3d", answered: { consolidate: T1 }, ...v }, ageS)];
  ok(kinds(seen(row({}), w)) === "none", "the same stamper, no newer answer for the pass: not back, running or not");
  ok(kinds(seen(row({ running: false }), w)) === "none" && kinds(seen(row({}, 500), w)) === "none" && kinds(seen(row({ ended: true }), w)) === "none", "awake, stale or ended with the same marks: not back");
  ok(kinds(seen(row({ answered: { consolidate: T2 } }), w)) === "back", "a newer answer for the pass: back");
  ok(kinds(seen(row({ answered: { consolidate: T2 }, running: false }, 500), w)) === "back", "and it is back whatever the row's state since: awake, or stale");
  ok(kinds(seen(row({ answered: { consolidate: T1, extract: T2 } }), w)) === "none", "another pass's answer is not this one's");
  ok(kinds(seen(row({ answered: undefined }), w)) === "none" && kinds(seen(row({ answered: { extract: T2 } }), w)) === "none", "the same stamper's row with no answer for the pass, where it had one, is not back: an answer is read, never its absence");
  ok(kinds(seen(row({ answered: { consolidate: "2026-12-28T19:00:00.000Z" } }), w)) === "back", "marks are read for change, not order: an answer stamped by a clock behind is still another answer");
  ok(kinds(seen(row({ waitRun: "ffff0000", answered: undefined }), w)) === "back" && kinds(seen([beat(SLEEP, asleep)], w)) === "back", "another stamper's mark, or none: the worker was started again, which waits anew if its provider is still out");
  ok(kinds(seen([], w)) === "back" && kinds(seen([beat(EXTR, {})], w)) === "back", "the row gone: back");
  const never = [{ pass: "consolidate", key: SLEEP, run: "0a1b2c3d", answered: null }];
  ok(kinds(seen([beat(SLEEP, { ...asleep, waitRun: "0a1b2c3d" })], never)) === "none" && kinds(seen([beat(SLEEP, { ...asleep, waitRun: "0a1b2c3d", answered: { consolidate: T1 } })], never)) === "back", "a pass with no answer before the wait is back at its first");
  const two = [...w, { pass: "consolidate", key: CONS, run: null, answered: null }];
  ok(kinds(seen([...row({ answered: { consolidate: T2 } }), beat(CONS, {})], two)) === "none", "two rows said a pass waited: both must be back, and a follower's row with no marks, as it waited, is not");
  ok(kinds(seen([...row({ answered: { consolidate: T2 } }), beat(CONS, { waitRun: "12345678", answered: { consolidate: T2 } })], two)) === "back", "both back: the outage's passes are");
  ok(kinds(seen([...row({ answered: { consolidate: T2 } }), beat(EXTR, { waitingMidPass: ["extract"] })], w)) === `waiting extract@mid-pass@${EXTR}`, "any pass waiting is a wait, whoever is back");
  // A row whose marks are not of the shape carries none.
  const odd = beat(SLEEP, { ...asleep, waitRun: "not-a-mark", answered: { consolidate: "yesterday" } });
  ok(odd.waitRun === undefined && odd.answered === undefined && beat(SLEEP, { ...asleep, answered: { nosuchpass: T1 } }).answered === undefined, "marks not of the shape (a mark that is no eight hex digits, a time that is no stamp's, a name that is no pass) are left off the row");
}

// ---------------------------------------------------------------------------
// The count, one read at a time.
// ---------------------------------------------------------------------------
const cfg = { noticeS: 900, everyS: 60 };
const at = (s: number): string => new Date(Date.parse(NOW) + s * 1000).toISOString();
const waiting: Seen = { kind: "waiting", waiters: [{ pass: "consolidate", at: "start", key: SLEEP, run: "0a1b2c3d", answered: null }] };
const back: Seen = { kind: "back" };
/** Reads every 60 s from `from`, each seeing what `what` gives for its second; the state after each, and the actions asked. */
const run = (state: NoticeState, from: number, reads: number, what: (s: number) => Seen, c = cfg) => {
  const actions: { s: number; action: NonNullable<ReturnType<typeof step>["action"]> }[] = [];
  for (let i = 0; i < reads; i++) {
    const s = from + i * 60;
    const r = step(state, what(s), at(s), c);
    state = r.state;
    if (r.action) {
      actions.push({ s, action: r.action });
      // As the store does: the item's id is kept once it is opened.
      if ("open" in r.action) state = { ...state, item: "11111111-2222-3333-4444-555555555555", opened: at(s) };
    }
  }
  return { state, actions };
};
{
  const first = step(noOutage(at(-60)), waiting, at(0), cfg);
  ok(first.state.waitedS === 0 && first.state.since === at(0) && first.state.last === "waiting" && first.action === null && JSON.stringify(first.state.waited) === JSON.stringify([{ pass: "consolidate", key: SLEEP, run: "0a1b2c3d", answered: null }]),
    "a wait seen once counts nothing: it is the first sighting, kept with the row's marks");
  // Fourteen minutes of waiting, then the pass is back: nothing is opened, and nothing is left in hand.
  const short = run(noOutage(at(-60)), 0, 15, () => waiting);
  ok(short.actions.length === 0 && short.state.waitedS === 840, `fourteen minutes of waiting open nothing (${short.state.waitedS} s counted)`);
  const shortEnd = run(short.state, 900, 7, () => back);
  ok(shortEnd.actions.length === 0 && shortEnd.state.since === null && shortEnd.state.waitedS === 0, "and once the pass has been back for five minutes, no outage is in hand");

  // Past the set time: one item, once, however long it lasts.
  const long = run(noOutage(at(-60)), 0, 100, () => waiting);
  ok(long.actions.length === 1 && long.actions[0].s === 900 && "open" in long.actions[0].action, `a wait past fifteen minutes opens one item, at the sixteenth read, and no second in ${Math.round(long.state.waitedS / 60)} min`);
  const text = long.actions[0] && "open" in long.actions[0].action ? long.actions[0].action.open : "";
  ok(/^Outage: consolidate has waited 15 min for the model server or the decision tier, first seen waiting at 2026-12-28 19:30 UTC\. Waiting now: consolidate \(at its start\)\./.test(text) && text.includes("jev/h2o/install.sh --check") && text.includes("closed by the coordinator once the pass is back"),
    `the item says which pass, for how long, since when, where to look and that it closes itself (${text})`);
  // Back: closed once, five minutes after the first read that found it back.
  const over = run(long.state, 6000, 10, () => back);
  ok(over.actions.length === 1 && over.actions[0].s === 6300 && "close" in over.actions[0].action && over.actions[0].action.item === long.state.item && over.state.since === null && over.state.item === null,
    `the pass back closes it once, ${CLEAR_S} s after it was first found back, and no outage is left in hand (${JSON.stringify(over.actions.map((a) => a.s))})`);
  const reason = over.actions[0] && "close" in over.actions[0].action ? over.actions[0].action.close : "";
  ok(/^consolidate is back since about 2026-12-28 21:10 UTC \(its provider answered, or the pass was started again\), after about 99 min seen waiting: closed by the coordinator\.$/.test(reason), `the reason says since when it is back and how long it was seen waiting (${reason})`);
  // Back is a fact of the rows, not of how often they are read: found back, then a coordinator away for an hour, the next read closes it.
  const found = step(long.state, back, at(6000), cfg);
  const later = step(found.state, back, at(6000 + 3600), cfg);
  ok(found.action === null && found.state.backSince === at(6000) && later.action !== null && "close" in later.action, "found back, and still back an hour later with no read between: closed at that read");

  // A provider that answers a probe and fails the next call: back for a minute, waiting again. One outage, never closed, the count going on.
  const flap = run(noOutage(at(-60)), 0, 60, (s) => (Math.floor(s / 60) % 4 === 3 ? back : waiting));
  ok(flap.actions.length === 1 && "open" in flap.actions[0].action && flap.actions[0].s > 900 && flap.state.item !== null, `a pass back for a minute in every four is one outage: opened once (at ${flap.actions[0]?.s} s), never closed`);
  const rewait = run(long.state, 6000, 60, (s) => (Math.floor(s / 60) % 6 === 5 ? waiting : back));
  ok(rewait.actions.length === 0 && rewait.state.item === long.state.item, "a wait seen within five minutes of each time it was found back begins that time again: an hour of it closes nothing");
  // Neither a wait nor back (the scheduler awake, a wake having ended the wait): the count is held, neither grown nor dropped.
  const held = run(noOutage(at(-60)), 0, 12, () => waiting);
  const awake = run(held.state, 720, 30, () => ({ kind: "none" }));
  ok(awake.actions.length === 0 && awake.state.waitedS === held.state.waitedS && awake.state.since === at(0), "reads that see neither a wait nor the pass back hold the count as it is");
  const again = run(awake.state, 2520, 6, () => waiting);
  ok(again.actions.length === 1 && "open" in again.actions[0].action && again.actions[0].s === 2520 + 4 * 60, `and the next sleep's wait goes on from it: its first read counts nothing, and the item opens once fifteen minutes are counted in all (${again.actions[0]?.s} s)`);
  // Found back, then not (the row that was gone is there again with its old marks): the five minutes begin again.
  const wobble = run(long.state, 6000, 60, (s) => (Math.floor(s / 60) % 4 === 3 ? { kind: "none" } : back));
  ok(wobble.actions.length === 0 && wobble.state.item === long.state.item, "back three reads in four, never five minutes on end, closes nothing");
  // A coordinator that was not running: the time it was away is not waiting.
  const away = step({ ...held.state }, waiting, at(660 + 7200), cfg);
  ok(away.state.waitedS === held.state.waitedS + 120 && away.action === null, `two hours between two reads count as two periods, not two hours (${away.state.waitedS - held.state.waitedS} s)`);
  ok(step({ ...held.state, at: at(700) }, waiting, at(660), cfg).state.waitedS === held.state.waitedS, "a clock that went back counts nothing");
  // A short wait long ago is forgotten; one that opened an item is closed after a day unseen, saying so.
  const stale = step({ ...held.state, last: "none" }, { kind: "none" }, at(660 + FORGET_S + 1), cfg);
  ok(stale.state.since === null && stale.action === null, "a wait that opened nothing is forgotten six hours after its last sighting");
  const lastSeen = Date.parse(long.state.lastWait ?? "") / 1000 - Date.parse(NOW) / 1000;
  const kept = step({ ...long.state, last: "none" }, { kind: "none" }, at(lastSeen + GIVE_UP_S - 60), cfg);
  ok(kept.state.item === long.state.item && kept.action === null, "an outage whose item is open is kept while its passes say nothing, for a day");
  const gaveUp = step({ ...long.state, last: "none" }, { kind: "none" }, at(lastSeen + GIVE_UP_S + 60), cfg);
  ok(gaveUp.state.since === null && gaveUp.action !== null && "close" in gaveUp.action && gaveUp.action.item === long.state.item
      && /^consolidate was last seen waiting at 2026-12-28 21:09 UTC, and nothing has said it is back since: closed by the coordinator after a day, the outage's end not seen\.$/.test(gaveUp.action.close),
    `and after a day with nothing said, the item is closed saying its end was not seen (${gaveUp.action && "close" in gaveUp.action ? gaveUp.action.close : ""})`);
  // Other passes joining the outage are named, and each row's marks kept as of its own last sighting.
  const joined = step(first.state, { kind: "waiting", waiters: [{ pass: "extract", at: "mid-pass", key: EXTR, run: "aaaa1111", answered: T1 }] }, at(60), cfg);
  ok(passesOf(joined.state.waited).join() === "consolidate,extract" && joined.state.waited.map((w) => w.key).join() === `${SLEEP},${EXTR}` && joined.state.waitedS === 60 && joined.state.waited[0].run === "0a1b2c3d",
    "a second pass waiting joins the outage in hand: both named, both rows kept, one count, the first pass's marks as it last waited");
  const remarked = step(joined.state, { kind: "waiting", waiters: [{ pass: "consolidate", at: "start", key: SLEEP, run: "0a1b2c3d", answered: T2 }] }, at(120), cfg);
  ok(remarked.state.waited.find((w) => w.pass === "consolidate")?.answered === T2 && remarked.state.waited.length === 2, "a pass seen waiting again is kept with the marks it has now, once");
  // The set time is the setting's.
  const five = run(noOutage(at(-60)), 0, 8, () => waiting, { noticeS: 300, everyS: 60 });
  ok(five.actions.length === 1 && five.actions[0].s === 300, "at five minutes set, the item opens at five");
}

// ---------------------------------------------------------------------------
// The stored value read back, and the words' bounds.
// ---------------------------------------------------------------------------
{
  const s: NoticeState = { v: 1, at: at(0), last: "waiting", waitedS: 960, since: at(-960), lastWait: at(0), waited: [{ pass: "consolidate", key: SLEEP, run: "0a1b2c3d", answered: null }, { pass: "extract", key: EXTR, run: null, answered: T1 }],
    backSince: null, item: "AAAAAAAA-2222-3333-4444-555555555555", opened: at(-60) };
  const read = parseNotice(JSON.stringify(s), at(60));
  ok(JSON.stringify(read) === JSON.stringify({ ...s, item: s.item?.toLowerCase() }), "a stored outage reads back as it was written, its item's id in lower case");
  for (const junk of [null, "", "{}", "not json", "[]", "null", JSON.stringify({ v: 2, at: at(0), since: at(0) }), JSON.stringify({ v: 1, at: "yesterday", since: at(0) })]) {
    const r = parseNotice(junk, at(60));
    ok(r.since === null && r.waitedS === 0 && r.item === null && r.at === at(60), `a value not of the shape is no outage in hand, as of now (${JSON.stringify(junk)?.slice(0, 40)})`);
  }
  const noItem = parseNotice(JSON.stringify({ ...s, item: "not-an-id", waitedS: -5, waited: [{ pass: "a", key: "k" }, { pass: "a", key: "k", run: "x" }, { pass: "", key: "k" }, 7, { pass: "b" }] }), at(60));
  ok(noItem.item === null && noItem.opened === null && noItem.waitedS === 0 && JSON.stringify(noItem.waited) === JSON.stringify([{ pass: "a", key: "k", run: null, answered: null }]), "an id that is no uuid is no item; a count below zero is zero; a pass and its row are kept once, and one without both not at all");
  ok(parseNotice(JSON.stringify({ v: 1, at: at(0), last: "back", since: null }), at(60)).at === at(0), "with no outage in hand the last read's time is kept");
  const many = Array.from({ length: 30 }, (_, i) => `pass-${i}-${"x".repeat(80)}`);
  const longText = openText(many, many.map((p) => ({ pass: p, at: "start" as const })), 86_400 * 3, at(0));
  ok(longText.length <= 1000 && !/\n/.test(longText), `the item's text stays within open_item's 1000 characters, on one line, whatever waits (${longText.length})`);
  ok(closeReason(many, 86_400 * 3, at(0)).length <= 1000 && giveUpReason(many, at(0)).length <= 1000, "and so do the reasons it is closed with");
  ok(openText(["extract", "consolidate"], [], 5400, at(0)).startsWith("Outage: extract and consolidate have waited 90 min for"), "two passes are named with `and`, in the plural");
  ok(/after about 3 h seen waiting/.test(closeReason(["consolidate"], 3 * 3600, at(0))) && /waited 2\.5 h for/.test(openText(["consolidate"], [], 9000, at(0))), "two hours or more are said in hours");
}

// ---------------------------------------------------------------------------
// The watch: one read at a time, each thing said once.
// ---------------------------------------------------------------------------
{
  const lines: string[] = [];
  let calls = 0, inFlight = 0, most = 0;
  let answer: () => Promise<TickResult> = async () => ({ did: "counted", state: noOutage(NOW) });
  const w = watchOutages({
    sql: null as never, noticeS: 900, everyS: 0.02, err: (l) => lines.push(l), timeoutMs: 500,
    run: async () => { calls++; inFlight++; most = Math.max(most, inFlight); try { return await answer(); } finally { inFlight--; } },
  });
  await Bun.sleep(120);
  ok(calls >= 3 && lines.length === 0, `it reads every period, and a read with nothing to say says nothing (${calls} reads)`);
  answer = async () => { await Bun.sleep(100); return { did: "counted", state: noOutage(NOW) }; };
  await Bun.sleep(250);
  ok(most === 1, "a read that outlasts the period is not joined by a second");
  const state: NoticeState = { ...noOutage(NOW), waitedS: 930, since: NOW, lastWait: NOW, waited: [{ pass: "consolidate", key: SLEEP, run: null, answered: null }] };
  answer = async () => { throw new Error("connection refused\nmore"); };
  await Bun.sleep(150);
  const failed = lines.filter((l) => /could not read the passes' rows for an outage \(connection refused\) — the passes run on/.test(l));
  ok(failed.length === 1, `a read that fails is said once, however many fail (${lines.length} line(s))`);
  answer = async () => ({ did: "not-opened", why: "permission denied for table open_items", state });
  await Bun.sleep(150);
  const unopened = lines.filter((l) => /consolidate waited 16 min .* no item could be opened to say so \(permission denied for table open_items\) — the role this connects as needs the items and capture grant groups/.test(l));
  ok(unopened.length === 1, `an item that could not be opened is said once, with the grants it needs (${unopened.length})`);
  answer = async () => ({ did: "opened", item: "11111111-2222-3333-4444-555555555555", text: "t", state });
  await Bun.sleep(60);
  answer = async () => ({ did: "counted", state: noOutage(NOW) });
  ok(lines.some((l) => /^coordinator: consolidate waited 16 min for the model server or the decision tier: said by open item 11111111-2222-3333-4444-555555555555$/.test(l)), "an item opened is said, with its id");
  answer = async () => { throw new Error("gone again"); };
  await Bun.sleep(100);
  ok(lines.filter((l) => /could not read the passes' rows/.test(l)).length === 2, "a failure after a read that landed is said again");
  let closes = 0;
  answer = async () => (closes++ === 0 ? { did: "closed", item: "11111111-2222-3333-4444-555555555555", outcome: "changed", state: noOutage(NOW) } : { did: "counted", state: noOutage(NOW) });
  await Bun.sleep(100);
  ok(lines.some((l) => /^coordinator: the outage is over, and open item 11111111-2222-3333-4444-555555555555 is closed$/.test(l)), "an item closed is said");
  closes = 0;
  answer = async () => (closes++ === 0 ? { did: "closed", item: "11111111-2222-3333-4444-555555555555", outcome: "left dropped", state: noOutage(NOW) } : { did: "counted", state: noOutage(NOW) });
  await Bun.sleep(100);
  ok(lines.some((l) => /the outage is over; open item 11111111-2222-3333-4444-555555555555 was not closed by this \(left dropped\)$/.test(l)), "an item the operator had settled is said as left");
  // The stop waits for a read in hand, and no read starts after it.
  let release: () => void = () => {};
  answer = () => new Promise<TickResult>((resolve) => { release = () => resolve({ did: "counted", state: noOutage(NOW) }); });
  await Bun.sleep(60);
  const before = calls;
  let stopped = false;
  const stopping = w.stop().then(() => { stopped = true; });
  await Bun.sleep(60);
  ok(!stopped && inFlight === 1, "the stop waits for the read in hand");
  release();
  await stopping;
  await Bun.sleep(80);
  ok(stopped && calls === before, "and no read starts after the stop");
  // A read that never ends does not hold the stop past its bound.
  const stuck = watchOutages({ sql: null as never, noticeS: 900, everyS: 0.02, err: () => {}, timeoutMs: 100, run: () => new Promise<TickResult>(() => {}) });
  await Bun.sleep(60);
  const t0 = Date.now();
  await stuck.stop();
  ok(Date.now() - t0 < 1000, `a read that never ends holds the stop for its bound and no longer (${Date.now() - t0} ms)`);
}

report();
