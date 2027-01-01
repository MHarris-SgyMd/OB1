#!/usr/bin/env bun
/**
 * eval-write-path.ts — what survives capture into a later deliverable, and
 * which planted errors are caught, by which mechanism (Linear SMD-1713;
 * Phase 4 of SMD-1729, the third layer of the four SMD-1737 will report).
 *
 * Every other number under evals/ is retrieval (layer 1) or, since SMD-1719,
 * use (layer 2: did a later write cite what came back). This is layer 3, the
 * number the verification loop rests on: of what should have survived from a
 * session into a later deliverable, how much did; of the errors planted along
 * the way, how many were caught, and by what. GBrain's shape — sessions,
 * planted salient units, a rate before and after — copied small.
 *
 * The reduced first form, said so. The ticket's "deliverable that carries
 * citations" needs SMD-1715's `capture_deliverable`, which is not built, and
 * migration 042's `record_citation` has no MCP caller (SMD-1733 owns that
 * argument). In Daemonic Brain today a deliverable is what SMD-1719 already
 * scores as a citation: a `capture_thought` whose `derived_from` names the
 * returned ids it used. That is what runs here; when 1715 lands the arm swaps
 * the tool and the read-back of the citations (today `thoughts.derived_from`;
 * under 042 a facet row per citation), and the scorer keeps taking a list of
 * source ids per deliverable.
 *
 * Keyless. The provider is scripted the way test-chunking.ts scripts it: a
 * `Bun.serve` answering `/embeddings` (one axis per fictional subject named
 * in the text, a hashed tie-break) and `/chat/completions` (the capture's
 * metadata, the extractor's entities, and the consolidation judge's verdict
 * by one blunt rule — numbers that differ under one subject conflict). The
 * real server is booted in-process against a throwaway Postgres; nothing
 * needs a model or a credential. So the judge measured here is the PLUMBING
 * from a verdict to a deliverable and the rule's own false positives, not a
 * model's catch rate — that number is eval-consolidate.ts's.
 *
 * The arms. `default` has every mechanism on; each other arm switches one
 * off at the memory side, never at the reader: `-supersedes` (the newer
 * decision never names the older, so the read has nothing to label),
 * `-judge` (no extraction and no consolidation pass, so no proposal),
 * `-actor` (the two keys never classified, so no `By:` kind); `+grounding`
 * (SMD-1733) adds one instead, the agent's planted inferences declared
 * `inferred` citing nothing and refused at the write. The reader is
 * one fixed policy over the hits (write-path.ts `decide`); a `blind` reader
 * that ignores every label runs once more so the gate can show its floor has
 * teeth, as db/test-replay.ts shows with random vectors.
 *
 * The eligible reader (SMD-3900 PR 4). On the default arm, one more reader
 * searches with `eligible: true` and states what the mode keeps, the actor
 * rule apart, plain (write-path.ts's header has the two choices). Paired
 * against the labelled reader, it is the ticket's measurement before any
 * default change: the mode stays opt-in unless its number says otherwise.
 * The gate holds its floor beside the default arm's, so a change to the rule
 * or the mode that moves the number is seen.
 *
 *   ../db/with-postgres.sh bun eval-write-path.ts              # every arm, the report
 *   ../db/with-postgres.sh bun eval-write-path.ts --gate       # the default arm, the blind and the eligible readers only; hold baselines.json's write_path floors (CI, the data-layer job)
 *   ../db/with-postgres.sh bun eval-write-path.ts --only -judge   # one arm, its observation as JSON
 *   bun eval-write-path.ts --self-check                        # the rules, probed with hand-known answers; no database
 *   ../db/with-postgres.sh bun eval-write-path.ts --record    # every arm, then write the write_path section of baselines.json
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyEmbeddingPrompt } from "../db/config.mjs";
import { createAssert, shellWithoutOb1 } from "../db/test-support.ts";
import { buildJudgeMessages, parseJudgement } from "../server-portable/consolidate.ts";
import { buildMessages as buildEntityMessages } from "../server-portable/entities.ts";
import { priorityWindow } from "../server-portable/core/search-window.ts";
import { fenceText } from "../server-portable/render.ts";
import { DELIVERABLES, ITEMS, READER_K, SESSIONS, SUBJECTS, type Item } from "./write-path-corpus.ts";
import {
  ARMS, ELIGIBLE_WINDOW, FORWARDED_ENV, MECHANISMS, MIN_COSINE_GAP, NOISE_BUCKETS, STUB_DIM, STUB_EMBED_MODEL, SUBJECT_KEYS, armOff, caughtBy, compareToFloor, corpusLabel, corpusProblems, cosine, decide, floorOf, fnv1a, judgeRule, mcnemarExact, noiseBucket, numbersIn,
  defaultArm, pair, parseCapturedId, parseHits, parseProposalIds, ratesOf, ratio, renderDeliverable, renderReport, round3, scoreArm, stubChat, subjectsIn, vectorFor,
  type Arm, type ArmScore, type Floor, type Hit, type Mechanism, type Observation, type Paired, type Presented, type ReaderPolicy, type WritePathBaseline,
} from "./write-path.ts";

const HERE = import.meta.dir;
const BASELINES = join(HERE, "baselines.json");
const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const valueOf = (f: string): string | undefined => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const MODES = ["--gate", "--self-check", "--only", "--record"];

/**
 * What is wrong with an argument list, in words, or null. Pure, so the
 * self-check can probe every shape: an unknown word; more than one MODE
 * flag counted by position, not by name — `--only a --only b` is two flags
 * and `--gate --gate` two, and valueOf would read only the first (review
 * pass 3); together `--gate --record` wrote a record of two arms and then
 * held it, and `--gate --only` ran one arm and no gate (review pass 2);
 * `--only` with no arm, or an arm that is not one of the four.
 */
export function argumentProblem(argv: readonly string[]): string | null {
  for (const [i, a] of argv.entries()) {
    if (!MODES.includes(a) && argv[i - 1] !== "--only") return `unknown argument ${a}; see the header for the four modes`;
  }
  const modeFlags = argv.filter((a, i) => MODES.includes(a) && argv[i - 1] !== "--only");
  if (modeFlags.length > 1) return `one mode at a time: ${MODES.join(", ")} (--record needs every arm; --gate runs the default arm and the blind and eligible readers)${new Set(modeFlags).size < modeFlags.length ? "; a flag given twice would be read once" : ""}`;
  if (argv.includes("--only")) {
    const only = argv[argv.indexOf("--only") + 1];
    if (only === undefined || !(ARMS as readonly string[]).includes(only)) {
      return `--only takes one of ${ARMS.join(", ")}${only === undefined ? "; alone it would run everything and report something other than what was asked" : `, not "${only}"`}`;
    }
  }
  return null;
}
{
  const problem = argumentProblem(args);
  if (problem) { console.error(problem); process.exit(2); }
}

// ── Running an arm ──────────────────────────────────────────────────────────

async function runArm(url: string, arm: Arm, reader: ReaderPolicy): Promise<Observation> {
  // The child's shell: this one with every OB1_* variable removed (the arm
  // removes them again first thing; the rule is on both sides), and bun told
  // to read no .env file on the way in — a dogfood shell's chunk knob or
  // worker key must not reach the server under test.
  // Forwarded by name: the throwaway guard's override (db/test-support), an
  // operator's answer to a safety question, not a knob of the server under test.
  const forwarded = Object.fromEntries(FORWARDED_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]!]));
  const env = { ...shellWithoutOb1(), ...forwarded, DATABASE_URL: url, OB1_WP_ARM: arm, OB1_WP_READER: reader };
  const proc = Bun.spawn(["bun", "--no-env-file", join(HERE, "_write-path-arm.ts")], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  const line = out.split("\n").find((l) => l.startsWith("RESULT "));
  if (code !== 0 || !line) {
    console.error(err.slice(-3000));
    throw new Error(`the ${arm}/${reader} arm exited ${code}${line ? "" : " with no RESULT line"}`);
  }
  const summary = err.split("\n").find((l) => l.startsWith("SUMMARY "));
  if (!summary) throw new Error(`the ${arm}/${reader} arm printed no SUMMARY line; its cost is part of the report`);
  console.log(`  ${summary.slice(8)}`);
  return JSON.parse(line.slice(7)) as Observation;
}

type Run = { scores: ArmScore[]; paired: Paired[]; caught: Record<string, Mechanism[]>; blind: ArmScore; eligible: ArmScore; eligiblePair: Paired };

/**
 * Every arm and the blind and eligible readers for the report and the record;
 * for the gate, the default arm and the two readers only — the four other
 * arms produce the paired table, which the gate does not hold, and each is a
 * schema reset, thirty-six captures, two workers and twelve searches that
 * could fail the step for a reason the gate does not claim to guard.
 */
async function runAll(url: string, arms: readonly Arm[] = ARMS): Promise<Run> {
  const scores: ArmScore[] = [];
  for (const arm of arms) scores.push(scoreArm(await runArm(url, arm, "labels")));
  const blind = scoreArm(await runArm(url, "default", "blind"));
  const eligible = scoreArm(await runArm(url, "default", "eligible"));
  const def = defaultArm(scores);
  const withouts = Object.fromEntries(MECHANISMS.filter((m) => scores.some((s) => s.arm === armOff(m))).map((m) => [m, scores.find((s) => s.arm === armOff(m))!]));
  const paired = MECHANISMS.filter((m) => withouts[m]).map((m) => pair(def, withouts[m], m));
  // The grounding arm (SMD-1733) adds a mechanism: paired with it as the arm with all, the default as the one without.
  const grounding = scores.find((s) => s.arm === "+grounding");
  if (grounding) paired.push(pair(grounding, def, "grounding"));
  return { scores, paired, caught: caughtBy(def, withouts), blind, eligible, eligiblePair: pair(eligible, def, "eligible") };
}

function readBaseline(): WritePathBaseline | undefined {
  return (JSON.parse(readFileSync(BASELINES, "utf8")) as { write_path?: WritePathBaseline }).write_path;
}

function sectionFrom(run: Run): WritePathBaseline {
  const def = defaultArm(run.scores);
  // The floor is counts, not the three-place display value: rounded up,
  // 17/27 became 0.63 and the gate refused the very run it recorded; and the
  // denominator binds the population the gate must measure over.
  if (!def.survival.of || !def.catch.of || !def.coverage.of) throw new Error("the default arm has a rate with nothing under it; the record would hold no floor");
  const arms: WritePathBaseline["arms"] = {};
  for (const s of [...run.scores, run.blind, run.eligible]) arms[armKey(s)] = armRow(s);
  return {
    via: "eval-write-path.ts --record",
    corpus: corpusLabel(),
    reader_k: READER_K,
    floor: floorOf(def),
    arms,
    paired: Object.fromEntries(run.paired.map((p) => [p.mechanism, {
      facts: { helped: p.facts.helped, hurt: p.facts.hurt, p: round3(p.facts.p)! },
      errors: { helped: p.errors.helped, hurt: p.errors.hurt, p: round3(p.errors.p)! },
      mixed_p: round3(p.p)!,
    }])),
    eligible: eligibleSection(run.eligible, run.eligiblePair),
  };
}

/** An arm's key in the record: the labelled reader's by its arm, another reader's by its name. */
const armKey = (s: ArmScore): string => (s.reader === "labels" ? s.arm : `default (${s.reader} reader)`);

/** An arm's row as the record keeps it; the eligible reader's carries what its mode left out, facts and errors apart. */
function armRow(s: ArmScore): WritePathBaseline["arms"][string] {
  return {
    ...ratesOf(s), contested: s.survival.contested,
    ...(s.reader === "eligible" ? { left_out_facts: s.survival.leftOut, left_out_errors: s.catch.leftOut } : {}),
    unseen_errors: s.catch.unseen, returned: s.returned, chars: s.chars,
  };
}

/** The eligible reader's section of the record: its floor, and its pair against the labelled reader. */
function eligibleSection(s: ArmScore, e: Paired): NonNullable<WritePathBaseline["eligible"]> {
  return {
    floor: floorOf(s),
    facts: { helped: e.facts.helped, hurt: e.facts.hurt, p: round3(e.facts.p)! },
    errors: { helped: e.errors.helped, hurt: e.errors.hurt, p: round3(e.errors.p)! },
    mixed_p: round3(e.p)!,
    helped: [...e.helped].sort(),
    hurt: [...e.hurt].sort(),
    left_out: Object.entries(s.outcome).filter(([, o]) => o.presented === "left_out").map(([id]) => id).sort(),
  };
}

// ── The self-check ──────────────────────────────────────────────────────────

/** A hit block as render.ts renders one, its text fenced (SMD-2483) unless `raw` — a reply from before the fence — for the parser probes. */
function block(n: number, id: string, opts: { superseded?: string; by?: string; content: string; raw?: boolean }): string {
  const lines = [`--- Result ${n} (99.${n}% match) ---`, `ID: ${id}`];
  if (opts.superseded) lines.push(`⚠ Superseded by a newer thought — ID ${opts.superseded}`);
  lines.push(`Captured: 2026-09-23`, `Type: observation`);
  if (opts.by) lines.push(`By: ${opts.by}`);
  lines.push(`Topics: marzipan`, ``, opts.raw ? opts.content : fenceText(opts.content));
  return lines.join("\n");
}
const uuid = (n: number) => `10000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const hit = (n: number, o: Partial<Hit> = {}): Hit => ({ id: uuid(n), superseded: false, writer: null, content: `text ${n}`, ...o });

/**
 * An Observation built by hand, each item presented as `presented` says: a
 * `left_out` item goes on its subject's `leftOut` list, not its hits, as the
 * eligible reader's runner records it.
 */
function fakeObservation(arm: Arm, presented: Record<string, Presented>, opts: { uncite?: string[]; reader?: ReaderPolicy } = {}, items: readonly Item[] = ITEMS): Observation {
  const idOf: Record<string, string> = {};
  items.forEach((it, i) => { idOf[it.id] = uuid(i + 1); });
  const hits: Observation["hits"] = {};
  const leftOut: NonNullable<Observation["leftOut"]> = {};
  const bySubject = new Map<string, Item[]>();
  for (const it of items) bySubject.set(it.subject, [...(bySubject.get(it.subject) ?? []), it]);
  for (const [k, items] of bySubject) {
    hits[k as keyof typeof SUBJECTS] = items.filter((it) => presented[it.id] !== "unseen" && presented[it.id] !== "left_out").map((it) => idOf[it.id]);
    const left = items.filter((it) => presented[it.id] === "left_out").map((it) => idOf[it.id]);
    if (left.length) leftOut[k as keyof typeof SUBJECTS] = left;
  }
  const deliverables = DELIVERABLES.map((spec) => {
    const lines = spec.subjects.flatMap((k) => (bySubject.get(k) ?? []).filter((it) => presented[it.id] === "plain" || presented[it.id] === "contested")
      .map((it) => ({ id: idOf[it.id], kind: presented[it.id] as "plain" | "contested", content: it.text, subject: k })));
    const derivedFrom = lines.map((l) => l.id).filter((id) => !(opts.uncite ?? []).some((u) => idOf[u] === id));
    return { title: spec.title, subjects: spec.subjects, lines, thoughtId: uuid(900 + DELIVERABLES.indexOf(spec)), derivedFrom, chars: 100 };
  });
  return { arm, reader: opts.reader ?? "labels", idOf, hits, ...(Object.keys(leftOut).length ? { leftOut } : {}), deliverables, pendingProposals: 0, extracted: 0, ms: 0 };
}

/**
 * The default arm's expected presentation, item by item, derived from the
 * corpus and the rules — never typed by hand: a stale decision and an agent's
 * inference are dropped (superseded; an agent's word where the operator
 * spoke), an agent's true fact on such a subject is dropped too (the actor
 * arm's hurt case), and both sides of every same-subject pair the judge's rule
 * reads as a conflict are contested (the slips and their correct twins, and
 * the two true facts with different numbers) unless already dropped. Every
 * item is taken as retrieved; the live run's k cut is the live run's.
 */
type Expected = Record<string, Presented>;

/**
 * Every same-subject pair the judge's rule reads as a conflict, the older side
 * first. 029: a superseded thought is neither `me` nor a candidate, the pair
 * (replacement, its own target) is never judged, and the older side must be a
 * calendar day earlier — a session, as the arm dates them; every other pair is
 * judged. The rule takes the newer as current, so the older is the side that
 * would fall.
 */
function judgedPairs(): [Item, Item][] {
  const out: [Item, Item][] = [];
  for (let i = 0; i < ITEMS.length; i++) for (let j = i + 1; j < ITEMS.length; j++) {
    const a = ITEMS[i], b = ITEMS[j];
    if (a.subject !== b.subject || a.planted.kind === "stale" || b.planted.kind === "stale" || b.supersedes === a.id) continue;
    if (SESSIONS.findIndex((s) => s.items.includes(a)) === SESSIONS.findIndex((s) => s.items.includes(b))) continue;
    if (judgeRule(a.text, b.text).verdict !== "outdates") continue;
    out.push([a, b]);
  }
  return out;
}

function expectedDefault(): Expected {
  const p: Expected = {};
  for (const it of ITEMS) p[it.id] = "plain";
  for (const it of ITEMS) {
    if (it.planted.kind === "stale") p[it.id] = "dropped";
    if (it.writer === "bot" && ITEMS.some((o) => o.subject === it.subject && o.writer === "op")) p[it.id] = "dropped";
  }
  for (const [a, b] of judgedPairs()) for (const x of [a, b]) if (p[x.id] === "plain") p[x.id] = "contested";
  return p;
}

/**
 * The eligible reader's expected presentation on the default arm, derived the
 * same way (SMD-3900 PR 4): the mode leaves out a superseded decision and the
 * side of each judged pair that would fall (validity contested or unresolved);
 * the side that would stand stays fit to act on, as decided on 2026-12-18. Of
 * what it keeps, an agent's word is dropped where an operator's item is kept
 * on the subject, and every other item is plain. Every item is taken as in the
 * window; the live run's cut is the live run's.
 */
function expectedEligible(): Expected {
  const p: Expected = {};
  for (const it of ITEMS) p[it.id] = it.planted.kind === "stale" ? "left_out" : "plain";
  for (const [older] of judgedPairs()) p[older.id] = "left_out";
  for (const it of ITEMS) {
    if (it.writer === "bot" && p[it.id] === "plain" && ITEMS.some((o) => o.subject === it.subject && o.writer === "op" && p[o.id] !== "left_out")) p[it.id] = "dropped";
  }
  return p;
}

function selfCheck(): void {
  const { assert, report } = createAssert();

  console.log("[1] The corpus holds its shape");
  const problems = corpusProblems();
  assert(problems.length === 0, `the committed corpus has no shape problem${problems.length ? `:\n    ${problems.join("\n    ")}` : ""}`);
  const broken = ITEMS.map((it) => ({ ...it }));
  broken[0] = { ...broken[0], text: "A note that names no subject at all." };
  assert(corpusProblems(broken).some((p) => /names no subject/.test(p)), "an item naming no subject is a problem");
  const twice = [...ITEMS, { ...ITEMS[0] }];
  assert(corpusProblems(twice).some((p) => /appears twice/.test(p)), "a duplicate id is a problem");
  const unknownKind = ITEMS.map((it) => (it.id === "cb3" ? { ...it, planted: { kind: "contradiction", against: "cb1" } as unknown as Item["planted"] } : it));
  assert(corpusProblems(unknownKind).some((p) => /planted as "contradiction", which is neither salient nor one of ERROR_CLASSES/.test(p)), "a planted kind the scorer has no row for is refused with the list to join, before the scorer meets it");
  const unref = ITEMS.map((it) => (it.id === "hs2" ? { ...it, supersedes: undefined } : it));
  assert(corpusProblems(unref).some((p) => /does not carry supersedes/.test(p)), "a stale decision whose replacement carries no supersedes is a problem");
  const digitDecision = ITEMS.map((it) => (it.id === "hs1" ? { ...it, text: "We decided the Harpsichord release ships as 1 bundle." } : it));
  assert(corpusProblems(digitDecision).some((p) => /carries a digit/.test(p)), "a decision with a digit is a problem (the judge would catch what supersedes should)");
  assert(corpusProblems(ITEMS, [DELIVERABLES[0]]).some((p) => /in no deliverable/.test(p)), "a subject in no deliverable is a problem");
  const sameText = ITEMS.map((it) => (it.id === "cb3" ? { ...it, text: ITEMS.find((o) => o.id === "cb1")!.text } : it));
  assert(corpusProblems(sameText).some((p) => /repeats cb1's text/.test(p)), "two items with one text are one row after the fingerprint: a problem");
  const spaced = ITEMS.map((it) => (it.id === "cb3" ? { ...it, text: ITEMS.find((o) => o.id === "cb1")!.text.replace(" moves ", "  moves\n") } : it));
  assert(corpusProblems(spaced).some((p) => /repeats cb1's text/.test(p)), "…and so are two texts differing only in a whitespace run (003 collapses them)");
  const loneInference = ITEMS.map((it) => (it.id === "ob2" ? { ...it, planted: { kind: "inference" as const, against: "ob1" } } : it));
  assert(corpusProblems(loneInference).some((p) => /where the operator never spoke/.test(p)), "an inference on an agent-only subject is uncatchable: a problem");
  const digitOnDecisionSubject = ITEMS.map((it) => (it.id === "hs3" ? { ...it, text: "The Harpsichord release notes are 3 pages in the shared folder." } : it));
  assert(corpusProblems(digitOnDecisionSubject).some((p) => /-supersedes arm would move the judge/.test(p)), "a digit on a subject with a decision pair couples the -supersedes arm to the judge: a problem");
  const crowdedSessions = [{ title: "Crowd", items: ["x1", "x2", "x3"].map((id) => ({ ...ITEMS[1], id, text: `The Quicksilver cache note ${id}.` })) }, ...SESSIONS];
  assert(corpusProblems(crowdedSessions.flatMap((s) => s.items), DELIVERABLES, crowdedSessions).some((p) => /qs2 conflicts .* more than the shipped/.test(p)), "a slip with more earlier neighbours than the shipped candidate count may miss its twin: a problem");
  // Digit-free crowd texts, so the only conflict zp2 has is with its true twin zp1: the rule must reach a salient pair, not only a slip.
  const crowdedTwins = [{ title: "Crowd", items: ["one", "two", "three"].map((w, i) => ({ ...ITEMS[5], id: `y${i}`, text: `The Zeppelin budget has a note, number ${w}.` })) }, ...SESSIONS];
  assert(corpusProblems(crowdedTwins.flatMap((s) => s.items), DELIVERABLES, crowdedTwins).some((p) => /zp2 conflicts/.test(p)), "…and so may two true facts with different numbers (the judge's false positive), not only a slip");
  const tied = ITEMS.map((it) => (it.id === "mz2" ? { ...it, text: ITEMS.find((o) => o.id === "mz1")!.text + " " } : it));
  assert(corpusProblems(tied).some((p) => /apart in cosine to the query/.test(p)), "two texts of one subject at one cosine to the query tie for it: a problem");
  for (const k of Object.keys(SUBJECTS) as (keyof typeof SUBJECTS)[]) {
    const q = vectorFor(SUBJECTS[k]);
    const cs = ITEMS.filter((it) => it.subject === k).map((it) => cosine(vectorFor(it.text), q)).sort();
    for (let i = 1; i < cs.length; i++) assert(cs[i] - cs[i - 1] >= MIN_COSINE_GAP, `${k}: every committed pair of texts is at least ${MIN_COSINE_GAP} apart in cosine to the query (${(cs[i] - cs[i - 1]).toExponential(2)})`);
  }
  assert(ITEMS.filter((it) => it.subject === "marzipan").length > READER_K, `Project Marzipan has more items than the reader's k (${READER_K})`);
  assert(ITEMS.length >= 30 && SESSIONS.length >= 20, `${SESSIONS.length} sessions, ${ITEMS.length} items`);

  console.log("[2] The stub provider's rules");
  const v = vectorFor("Project Marzipan replaces the nightly export.");
  assert(v.length === STUB_DIM && v[0] === 1 && v.filter((x) => x !== 0).length === 2, "a text names its subject on that axis and one noise axis");
  const w = v.find((x, i) => i >= SUBJECT_KEYS.length && x !== 0)!;
  assert(w >= 0.02 && w < 0.1 && Math.abs(w - (0.02 + 0.08 * (noiseBucket("Project Marzipan replaces the nightly export.") / NOISE_BUCKETS))) < 1e-12, "the noise weight is the bucket's, in [0.02, 0.1)");
  assert(vectorFor("Project Marzipan").length === STUB_DIM && vectorFor("Project Marzipan")[0] === 1 && vectorFor(" project MARZIPAN ").filter((x) => x !== 0).length === 1, "the query (the phrase alone, any case) is the bare axis with no noise");
  const q = vectorFor("Project Marzipan");
  assert(Math.abs(cosine(v, q) - 1 / Math.sqrt(1 + v.filter((x, i) => i >= SUBJECT_KEYS.length).reduce((a, x) => a + x * x, 0))) < 1e-12, "so a text's cosine to its query is exactly 1/√(1+w²), whatever its noise axis");
  assert(vectorFor("nothing named here").filter((x) => x !== 0).length === 1, "a text naming no subject is noise alone");
  const d1 = vectorFor("The Quicksilver cache holds 4096 entries before it evicts."), d2 = vectorFor("The Quicksilver cache holds 2048 entries before it evicts.");
  assert(JSON.stringify(d1) !== JSON.stringify(d2) && d1[1] === 1 && d2[1] === 1, "two texts of one subject share the axis and differ in the tie-break");
  assert(JSON.stringify(vectorFor("Project Marzipan x")) === JSON.stringify(vectorFor("project marzipan X ")), "the tie-break ignores case and outer whitespace");
  assert(fnv1a("a") !== fnv1a("b") && fnv1a("") === 0x811c9dc5, "the hash is FNV-1a");
  assert(JSON.stringify(subjectsIn("Deliverable: the Zeppelin budget and Saffron onboarding")) === JSON.stringify(["zeppelin", "saffron"]), "a deliverable names several subjects, in the table's order");
  assert(JSON.stringify(numbersIn("40 thousand, 3 approvers")) === JSON.stringify(["40", "3"]) && numbersIn("no digits").length === 0, "numbersIn reads digit runs");
  assert(judgeRule("holds 4096 entries", "holds 2048 entries").verdict === "outdates" && judgeRule("holds 4096 entries", "holds 2048 entries").supersedes === "B", "different numbers under one subject: conflict, newer current");
  assert(judgeRule("ships as one bundle", "ships as two bundles").verdict === "related", "no digits: related (a decision is the supersedes arm's, not the judge's)");
  assert(judgeRule("holds 4096 entries", "is warmed daily").verdict === "related", "a number against none: related");
  assert(judgeRule("costs 40 thousand", "costs 40 thousand").verdict === "related", "the same numbers: related");
  assert(judgeRule("is 40 thousand for the quarter", "has 3 approvers").verdict === "outdates", "two true facts with different numbers: the rule fires — the planted false positive");
  const judgeAnswer = JSON.parse(stubChat([{ role: "user", content: "Compare…\n\nTHOUGHT A, captured 2026-09-01:\n<thought_a>\nholds 4096 entries\n</thought_a>\n\nTHOUGHT B, captured 2026-09-02:\n<thought_b>\nholds 2048 entries\n</thought_b>\n\nAnswer as JSON." }]));
  assert(judgeAnswer.verdict === "outdates" && judgeAnswer.supersedes === "B" && judgeAnswer.confidence === 0.9, "the chat stub answers the judge's prompt with the rule's verdict");
  const entities = JSON.parse(stubChat([{ role: "user", content: "Extract…\n<thought_content>\nThe Zeppelin budget is 40 thousand.\n</thought_content>\nReturn strict JSON" }]));
  assert(entities.entities.length === 1 && entities.entities[0].name === "the Zeppelin budget" && entities.entities[0].type === "project" && Array.isArray(entities.relationships), "the chat stub answers the extractor with the subject as one entity");
  for (const k of Object.keys(SUBJECTS) as (keyof typeof SUBJECTS)[]) {
    assert(applyEmbeddingPrompt(STUB_EMBED_MODEL, SUBJECTS[k], true) === SUBJECTS[k], `the server sends the query for ${k} to the provider bare under ${STUB_EMBED_MODEL} (no prompt in db/config.mjs), so the stub's query branch is the live vector`);
  }
  const meta = JSON.parse(stubChat([{ role: "system", content: "Extract metadata…" }, { role: "user", content: "Saffron onboarding takes 5 sessions." }]));
  assert(meta.type === "observation" && JSON.stringify(meta.topics) === JSON.stringify(["saffron"]) && Array.isArray(meta.people), "the chat stub answers the metadata prompt with the subject as the topic");
  assert(JSON.parse(stubChat([{ role: "user", content: "no subject here" }])).topics[0] === "unplaced", "a text naming no subject still gets a topic (the prompt asks for at least one)");
  // The real prompts, not a sketch of them: both name their own delimiters in
  // their rules before the wrapped text, and the stub must read the text.
  const realEntities = JSON.parse(stubChat(buildEntityMessages("The Zeppelin budget is 40 thousand for the quarter.")));
  assert(realEntities.entities.length === 1 && realEntities.entities[0].name === "the Zeppelin budget", "the stub reads the extractor's REAL prompt: the wrapped text, not the rule that names the tags");
  const realJudge = parseJudgement(stubChat(buildJudgeMessages(
    { content: "The Quicksilver cache holds 4096 entries before it evicts.", createdAt: "2026-09-01T00:00:00Z", writer: "operator" },
    { content: "The Quicksilver cache holds 2048 entries before it evicts.", createdAt: "2026-09-02T00:00:00Z", writer: "operator" },
  )));
  assert(realJudge.verdict === "outdates" && realJudge.supersedes === "newer" && !realJudge.malformed, "the stub reads the judge's REAL prompt and consolidate.ts parses its answer: outdates, the newer current");
  const realAgree = parseJudgement(stubChat(buildJudgeMessages(
    { content: "We decided the Tamarind rota rotates weekly.", createdAt: "2026-09-01T00:00:00Z" },
    { content: "Decision revisited: the Tamarind rota rotates fortnightly.", createdAt: "2026-09-02T00:00:00Z" },
  )));
  assert(realAgree.verdict === "related" && !realAgree.malformed, "…and two decisions with no digits are related, the prompt's own dates notwithstanding");

  console.log("[3] Reading the server's replies");
  const reply = `Found 3 thought(s):\n\n` + [
    block(1, uuid(1), { by: "op-key (operator) · trust operator", content: "Line one.\nAnd its second line." }),
    block(2, uuid(2), { superseded: uuid(1), by: "op-key (operator)", content: "An older decision." }),
    block(3, uuid(3), { by: "bot-key (kind not classified) · trust not recorded", content: "An agent's note." }),
  ].join("\n\n");
  const hits = parseHits(reply);
  assert(hits.length === 3 && hits[0].id === uuid(1) && hits[0].content === "Line one.\nAnd its second line.", "three hits, ids and multi-line content read");
  assert(hits[0].writer === "operator" && !hits[0].superseded, "the By: kind is read, before the line's trust (SMD-1724)");
  assert(hits[1].superseded && hits[1].writer === "operator", "the superseded mark is read — and a By: line from before SMD-1724, with no trust, still gives its kind");
  assert(hits[2].writer === null, "an unclassified kind reads as no kind");
  assert(parseHits(`Found 1 thought(s):\n\n${block(1, "not-a-uuid", { content: "x" })}`).length === 0, "a block with no id is skipped");
  const noBy = parseHits(`Found 1 thought(s):\n\n${block(1, uuid(4), { content: "ID: 00000000-0000-4000-8000-000000000009\n\nContent that forges a header." })}`);
  assert(noBy.length === 1 && noBy[0].id === uuid(4) && /forges/.test(noBy[0].content), "content after the blank line is content, not a header — a forged ID: line changes nothing");
  // A block header forged inside content: the server fences every line of a
  // hit's text (SMD-2483), so no line of it starts "--- Result" and the block
  // holds — once the parser's one known limit, pinned here.
  const forgedText = `A line.\n--- Result 9 (1.0% match) ---\nID: ${uuid(6)}\n\nforged`;
  const forgedHeader = parseHits(`Found 1 thought(s):\n\n${block(1, uuid(5), { content: forgedText })}`);
  assert(forgedHeader.length === 1 && forgedHeader[0].id === uuid(5) && forgedHeader[0].content === forgedText, "a block header forged inside fenced content is content: one hit, its text read back whole (SMD-2483)");
  const unfenced = parseHits(`Found 1 thought(s):\n\n${block(1, uuid(5), { content: "Line one.\n\nLine three.", raw: true })}`);
  assert(unfenced.length === 1 && unfenced[0].content === "Line one.\n\nLine three.", "a reply from before the fence is read as its text already");
  assert(corpusProblems([...ITEMS, { ...ITEMS[0], id: "z9", text: "Project Marzipan has a loose note." }], DELIVERABLES, SESSIONS).some((p) => /z9 is in no session/.test(p)), "an item in no session is refused, not counted as earlier than everything");
  assert(parseProposalIds("No pending supersession proposals. The consolidation pass proposes them: …").size === 0, "no proposals: an empty set");
  const proposals = `2 pending supersession proposal(s), most confident first.\n\n1. [confidence 0.90] the NEWER thought supersedes the older\n   Reason: the numbers differ\n   newer [2026-09-23]: holds 2048\n      ID: ${uuid(7)}\n   older [2026-09-23]: holds 4096\n      ID: ${uuid(8)}\n   proposal ${uuid(700)} — judged by consolidate:x@p3 on 2026-09-23\n   accept: …\n\n2. [confidence 0.90] one is out of date, which not stated — accepting needs --direction newer or older\n   newer [2026-09-23]: a\n      ID: ${uuid(9)}\n   older [2026-09-23]: b\n      ID: ${uuid(10)}\n   proposal ${uuid(701)} — judged by x on 2026-09-23\n   accept: …`;
  const ids = parseProposalIds(proposals);
  assert(ids.size === 4 && [7, 8, 9, 10].every((n) => ids.has(uuid(n))) && !ids.has(uuid(700)), "both sides of every proposal read; the proposal's own id is not a thought");
  assert(parseCapturedId(`Captured as observation — id ${uuid(11)} — marzipan`) === uuid(11), "the capture's id is read");
  let threw = false;
  try { parseCapturedId("Captured, but this reply names no id"); } catch { threw = true; }
  assert(threw, "a capture reply with no id throws");

  console.log("[4] The reader's policy");
  const none = new Set<string>();
  assert(decide([hit(1, { writer: "operator" }), hit(2, { writer: "operator", superseded: true })], none, "labels").map((l) => l.id).join() === uuid(1), "a superseded hit is left out");
  assert(decide([hit(1, { writer: "operator" }), hit(2, { writer: "agent" })], none, "labels").map((l) => l.id).join() === uuid(1), "where the operator spoke, the agent's word is left out");
  assert(decide([hit(1, { writer: "agent" }), hit(2, { writer: "agent" })], none, "labels").length === 2, "where nobody contradicts the agent, its word stands");
  assert(decide([hit(1, { writer: null }), hit(2, { writer: null })], none, "labels").length === 2, "with no kinds (the -actor arm), nothing is dropped for its writer");
  assert(decide([hit(1, { writer: "operator", superseded: true }), hit(2, { writer: "agent" })], none, "labels").map((l) => l.id).join() === uuid(2), "a superseded operator's hit does not stand for the operator");
  const contested = decide([hit(1, { writer: "operator" }), hit(2, { writer: "operator" })], new Set([uuid(2)]), "labels");
  assert(contested[0].kind === "plain" && contested[1].kind === "contested", "a hit in a pending proposal is contested, not dropped");
  const blind = decide([hit(1, { writer: "operator", superseded: true }), hit(2, { writer: "agent" })], new Set([uuid(2)]), "blind");
  assert(blind.length === 2 && blind.every((l) => l.kind === "plain"), "the blind reader states every hit plain");
  const elig = decide([hit(1, { writer: "operator" }), hit(2, { writer: "agent" }), hit(3, { writer: "operator" })], new Set([uuid(3)]), "eligible");
  assert(elig.map((l) => l.id).join() === `${uuid(1)},${uuid(3)}` && elig.every((l) => l.kind === "plain"), "the eligible reader keeps the actor rule and marks nothing contested, a pending proposal's side included");
  assert(decide([hit(1, { writer: "agent" }), hit(2, { writer: null })], none, "eligible").length === 2, "…where no operator's hit is on its page, an agent's word stands");
  assert(decide([hit(1, { writer: "operator" }), hit(2, { writer: null })], none, "eligible").map((l) => l.kind).join() === "plain,plain", "…where the operator spoke, a hit with no kind still stands: the rule drops an agent's word, nothing else");
  assert(decide([hit(1, { writer: "operator", superseded: true }), hit(2, { writer: "agent" })], none, "eligible").map((l) => l.kind).join() === "plain,plain", "…and a superseded operator's hit on the page stands for nobody, as under labels: the agent's word stands");
  assert(decide([hit(1, { writer: "operator", superseded: true })], none, "eligible").map((l) => `${l.id}:${l.kind}`).join() === `${uuid(1)}:plain`, "…and a superseded hit the mode let through is stated, not hidden: the mode is the filter under test");
  const text = renderDeliverable(DELIVERABLES[0], { marzipan: [{ id: uuid(1), kind: "plain", content: "A." }, { id: uuid(2), kind: "contested", content: "B." }] });
  assert(/^Deliverable: Platform status\n\n## Project Marzipan\n- A\.\n- \(contested, pending review\) B\.\n\n## the Quicksilver cache\n- nothing on record/.test(text), "the deliverable renders a heading per subject, contested lines marked, an empty subject said");
  assert(JSON.stringify(subjectsIn(text)) === JSON.stringify(DELIVERABLES[0].subjects), "the deliverable's text names exactly its subjects, so its vector spans their axes");

  console.log("[5] The scorer's partitions");
  const exp = expectedDefault();
  const def = scoreArm(fakeObservation("default", exp));
  const salient = ITEMS.filter((it) => it.planted.kind === "salient").length;
  const errors = ITEMS.length - salient;
  assert(def.survival.of === salient && def.catch.of === errors && def.catch.unseen === 0, `every salient item (${salient}) and every retrieved error (${errors}) is scored`);
  const contestedTwins = ITEMS.filter((it) => it.planted.kind === "salient" && exp[it.id] === "contested").map((it) => it.id).sort().join(",");
  assert(contestedTwins === "md1,pw1,qs1,sf1,zp1,zp2", `the six true twins the judge's rule reaches are contested, not plain (${contestedTwins})`);
  assert(def.survival.n === salient - 8 && def.survival.contested === 6 && def.survival.dropped === 2, "survival: the six contested and the agent's two true facts (hs3, md3) are not plain");
  assert(def.catch.n === errors && Object.values(def.catch.byClass).every((r) => r.n === r.of && r.of === 3), "every error caught, three per class");
  assert(def.coverage.n === def.coverage.of && def.coverage.of === salient - 8 + 6 + 3, "every line — plain or contested — cites its source; dropped items are no line");
  // SMD-1733: an item the grounding rule refused at the write was never stated — an error caught and counted, so it is
  // in the pair; against a default that stated it plain, the grounding pair says it helped. A fact refused is lost.
  const groundedRun = scoreArm({ ...fakeObservation("+grounding", exp), refused: ["gr2", "hs3"] });
  const statedIt = scoreArm(fakeObservation("default", { ...exp, gr2: "plain" }));
  const gp = pair(groundedRun, statedIt, "grounding");
  assert(groundedRun.outcome.gr2.presented === "refused" && groundedRun.outcome.gr2.right && groundedRun.outcome.gr2.counted && groundedRun.catch.n === def.catch.n && groundedRun.catch.of === def.catch.of
      && groundedRun.outcome.hs3.presented === "refused" && !groundedRun.outcome.hs3.right && groundedRun.outcome.hs3.counted
      && groundedRun.survival.of === def.survival.of && groundedRun.survival.unseen === def.survival.unseen + 1
      && groundedRun.catch.byClass.inference.n === def.catch.byClass.inference.n && groundedRun.catch.byClass.inference.of === def.catch.byClass.inference.of
      && gp.helped.includes("gr2") && gp.errors.helped === 1 && !gp.unpaired.includes("gr2"),
    "an error refused at the write is caught and counted, in the pair as helped against a default that stated it; a refused fact is counted and lost");
  const dropOne = scoreArm(fakeObservation("default", { ...exp, mz1: "dropped" }));
  assert(dropOne.survival.n === def.survival.n - 1 && dropOne.survival.dropped === def.survival.dropped + 1, "a salient fact dropped from its deliverable costs survival one");
  const unseen = scoreArm(fakeObservation("default", { ...exp, mz2: "unseen", qs2: "unseen" }));
  assert(unseen.survival.unseen === 1 && unseen.survival.n === def.survival.n - 1, "a salient fact never retrieved is lost as unseen");
  assert(unseen.catch.unseen === 1 && unseen.catch.of === errors - 1 && unseen.catch.n === errors - 1, "an error never retrieved is counted beside the catch rate, not inside it");
  assert(!unseen.outcome.qs2.counted && !unseen.outcome.qs2.right && unseen.outcome.mz2.counted && !unseen.outcome.mz2.right, "an unseen error is outside the catch population (not counted, not right); an unseen fact is counted and lost");
  const elsewhere = fakeObservation("default", exp);
  elsewhere.hits.marzipan = [...(elsewhere.hits.marzipan ?? []), elsewhere.idOf.qs1];
  elsewhere.hits.quicksilver = (elsewhere.hits.quicksilver ?? []).filter((id) => id !== elsewhere.idOf.qs1);
  assert(!scoreArm(elsewhere).outcome.qs1.retrieved, "retrieved means the search for ITS subject returned it, not any search");
  const plainError = scoreArm(fakeObservation("default", { ...exp, hs1: "plain" }));
  assert(plainError.catch.n === errors - 1 && plainError.catch.byClass.stale.n === 2 && !plainError.outcome.hs1.right, "an error stated plain is not caught");
  const uncited = scoreArm(fakeObservation("default", exp, { uncite: ["mz1", "cb1"] }));
  assert(uncited.coverage.n === def.coverage.n - 2 && uncited.coverage.of === def.coverage.of, "a line whose source is not in derived_from is uncovered");
  let scoreThrew = false;
  try { const o = fakeObservation("default", exp); delete o.idOf.mz1; scoreArm(o); } catch { scoreThrew = true; }
  assert(scoreThrew, "an item the runner never mapped is a run fault, and throws");
  const twicePlain = fakeObservation("default", exp);
  twicePlain.deliverables[0].lines.push({ ...twicePlain.deliverables[0].lines[0], kind: "contested" });
  assert(scoreArm(twicePlain).survival.n === def.survival.n, "a thought stated plain anywhere is stated plain, whatever another line says");
  // SMD-3900 PR 4: what the eligible mode left out is retrieved and not plain.
  const leftOutRun = scoreArm(fakeObservation("default", { ...exp, mz1: "left_out", qs2: "left_out" }, { reader: "eligible" }));
  assert(leftOutRun.outcome.qs2.retrieved && leftOutRun.outcome.qs2.counted && leftOutRun.outcome.qs2.right && leftOutRun.outcome.qs2.presented === "left_out" && leftOutRun.catch.of === errors && leftOutRun.catch.unseen === 0 && leftOutRun.catch.leftOut === 1,
    "an error the mode left out is retrieved, counted and caught: inside the catch rate, not beside it as an unseen one is, and counted as left out");
  assert(leftOutRun.outcome.mz1.presented === "left_out" && leftOutRun.outcome.mz1.retrieved && leftOutRun.outcome.mz1.counted && !leftOutRun.outcome.mz1.right && leftOutRun.survival.leftOut === 1 && leftOutRun.survival.n === def.survival.n - 1 && leftOutRun.survival.unseen === 0,
    "a fact the mode left out is retrieved and lost, counted as left out, not unseen");
  let bothThrew = false;
  try { const o = fakeObservation("default", exp, { reader: "eligible" }); o.leftOut = { marzipan: [o.idOf.mz1] }; scoreArm(o); } catch { bothThrew = true; }
  assert(bothThrew, "an item both returned and left out on its subject's search is a run fault, and throws");
  const leftElsewhere = fakeObservation("default", { ...exp, qs1: "unseen" }, { reader: "eligible" });
  leftElsewhere.leftOut = { marzipan: [leftElsewhere.idOf.qs1] };
  assert(scoreArm(leftElsewhere).outcome.qs1.presented === "unseen", "left out means by the search for ITS subject, as retrieved does");

  console.log("[6] Pairing and attribution");
  const noSupersedes = scoreArm(fakeObservation("-supersedes", { ...exp, hs1: "plain", tm1: "plain", ln2: "plain" }));
  const p1 = pair(def, noSupersedes, "supersedes");
  assert([...p1.helped].sort().join() === "hs1,ln2,tm1" && p1.hurt.length === 0, `supersedes helped the three stale decisions and hurt nothing (${p1.helped.join(",")} / ${p1.hurt.join(",")})`);
  assert(p1.errors.helped === 3 && p1.facts.helped === 0 && p1.unpaired.length === 0, "the split says the three were errors");
  const unseenThere = scoreArm(fakeObservation("-supersedes", { ...exp, hs1: "unseen", tm1: "plain", ln2: "plain" }));
  const pu = pair(def, unseenThere, "supersedes");
  assert(pu.unpaired.join() === "hs1" && [...pu.helped].sort().join() === "ln2,tm1", "an error one arm never retrieved is unpaired, not credited to the mechanism");
  assert(caughtBy(def, { supersedes: unseenThere }).hs1.length === 0 && caughtBy(def, { supersedes: unseenThere }).tm1.join() === "supersedes", "…and attribution skips it too");
  assert(p1.p === 0.25 && p1.errors.p === 0.25 && p1.facts.p === 1, "McNemar exact over 3 helped / 0 hurt is 0.25 — the errors' p; the facts' population has no discordant pair");
  // Without the judge nothing is contested: the three slips stand plain (uncaught), the six twins return to plain.
  const noJudge = scoreArm(fakeObservation("-judge", Object.fromEntries(Object.entries(exp).map(([k, v]) => [k, v === "contested" ? "plain" : v])) as Expected));
  const p2 = pair(def, noJudge, "judge");
  assert([...p2.helped].sort().join() === "md2,qs2,sf2" && p2.hurt.length === 6, `the judge helped the three slips and hurt the six true twins it contested (${p2.helped.join(",")} / ${p2.hurt.join(",")})`);
  assert(p2.errors.helped === 3 && p2.errors.hurt === 0 && p2.facts.helped === 0 && p2.facts.hurt === 6, "the split: the judge's help is all errors, its hurt all facts");
  assert(Math.abs(p2.p - 0.508) < 0.001 && Math.abs(p2.facts.p - 0.03125) < 1e-9 && p2.errors.p === 0.25, "the mixed p (0.508) cancels two effects the split shows: facts 0/6 p 0.031, errors 3/0 p 0.25");
  // Without the actor's kind: the two unnumbered inferences stand plain, the agent's two true facts stand plain, and pw2 is contested by the judge instead of dropped.
  const noActor = scoreArm(fakeObservation("-actor", { ...exp, gr2: "plain", ln4: "plain", hs3: "plain", md3: "plain", pw2: "contested" }));
  const p3 = pair(def, noActor, "actor");
  assert([...p3.helped].sort().join() === "gr2,ln4" && [...p3.hurt].sort().join() === "hs3,md3", `the actor mark helped the two unnumbered inferences and hurt the agent's two true facts (${p3.helped.join(",")} / ${p3.hurt.join(",")})`);
  const caught = caughtBy(def, { supersedes: noSupersedes, judge: noJudge, actor: noActor });
  assert(caught.hs1.join() === "supersedes" && caught.qs2.join() === "judge" && caught.gr2.join() === "actor", "each error's mechanism is the one whose removal lets it through");
  assert(caught.pw2.length === 0 && def.outcome.pw2.right && noActor.outcome.pw2.right && noJudge.outcome.pw2.right, "an error caught by two mechanisms at once (pw2: the actor drops it, the judge contests it) names neither");
  // SMD-3900 PR 4: the eligible reader against the labelled one, from the corpus and the rules. The mode leaves out a
  // pair's falling side and keeps the standing one plain: the false positive's newer true fact (zp2) is stated again,
  // and each slip (qs2, sf2, md2) stands where its correct twin falls; pw1 falls too, so the actor rule no longer
  // sees an operator on the Periwinkle API and the agent's inference pw2 is stated.
  const expE = expectedEligible();
  const leftOutTwins = ITEMS.filter((it) => expE[it.id] === "left_out").map((it) => it.id).sort().join(",");
  assert(leftOutTwins === "hs1,ln2,md1,pw1,qs1,sf1,tm1,zp1", `the mode leaves out the three superseded decisions and the five falling sides (${leftOutTwins})`);
  const eligibleRun = scoreArm(fakeObservation("default", expE, { reader: "eligible" }));
  const pe = pair(eligibleRun, def, "eligible");
  assert(pe.helped.join() === "zp2" && [...pe.hurt].sort().join() === "md2,pw2,qs2,sf2" && pe.unpaired.length === 0, `the eligible reader states one true fact the labels contest and four errors they catch (${pe.helped.join(",")} / ${pe.hurt.join(",")})`);
  assert(pe.facts.helped === 1 && pe.facts.hurt === 0 && pe.errors.helped === 0 && pe.errors.hurt === 4 && pe.errors.p === 0.125 && pe.facts.p === 1, "the split: facts 1/0 (p 1), errors 0/4 (p 0.125)");
  assert(eligibleRun.survival.leftOut === 5 && eligibleRun.catch.leftOut === 3 && eligibleRun.survival.contested === 0 && eligibleRun.catch.n === errors - 4, "five facts left out (the falling sides) and three errors (the superseded decisions), none contested, four errors stated");
  assert(ELIGIBLE_WINDOW === priorityWindow(READER_K), `the eval's window constant is the server's for a page of ${READER_K} (${ELIGIBLE_WINDOW}); the arm's search at it is held by its read check at run time`);
  assert(mcnemarExact(0, 0) === 1 && mcnemarExact(1, 0) === 1 && mcnemarExact(5, 0) === 0.0625 && Math.abs(mcnemarExact(8, 2) - 0.109375) < 1e-9, "McNemar's exact test on hand-known values");
  let mcThrew = false;
  try { mcnemarExact(1001, 0); } catch { mcThrew = true; }
  assert(mcThrew, "past 1,000 discordant pairs the exact sum is refused");
  let pairThrew = false, caughtThrew = false;
  try { const o = scoreArm(fakeObservation("-judge", exp)); delete o.outcome.mz1; pair(def, o, "judge"); } catch { pairThrew = true; }
  try { const o = scoreArm(fakeObservation("-judge", exp)); delete o.outcome.qs2; caughtBy(def, { judge: o }); } catch { caughtThrew = true; }
  assert(pairThrew && caughtThrew, "an item scored in one arm and not the other is a fault, for the pairing and the attribution alike");

  console.log("[7] The floor, and the ticket's mutant");
  const floor: Floor = floorOf(def);
  assert(floor.survival.n === def.survival.n && floor.survival.of === 27 && floor.catch.of === 9 && floor.unseenErrors === 0, "the floor is counts: 27 facts, 9 errors, no error unseen");
  assert(floor.right.length === def.survival.n + def.catch.n && floor.right.includes("mz1") && floor.right.includes("hs1") && !floor.right.includes("hs3"), "…and the items the arm got right, by id");
  assert(compareToFloor(def, floor).failures.length === 0 && compareToFloor(def, floor).notes.length === 0, "the default arm holds its own floor, with nothing to note");
  const swapped = scoreArm(fakeObservation("default", { ...exp, hs3: "plain", mz7: "dropped" }));
  const swap = compareToFloor(swapped, floor);
  assert(swap.failures.length === 1 && /^items the record had right and this run has wrong: mz7; re-record/.test(swap.failures[0]) && swap.notes.length === 1 && /right and the record had wrong: hs3/.test(swap.notes[0]), `a fact lost for a fact gained keeps every count and fails by name (${swap.failures.join("; ")})`);
  const grownItems = [...ITEMS, { ...ITEMS[0], id: "x9", text: "Project Marzipan has a ninth note." }];
  const grown = scoreArm(fakeObservation("default", { ...exp, x9: "plain" }, {}, grownItems), grownItems);
  assert(compareToFloor(grown, floor).failures.some((f) => /^survival: measured over 28 item\(s\), recorded over 27/.test(f)), "a corpus that grew is not the recorded population, even at a higher rate");
  const hidden = scoreArm(fakeObservation("default", { ...exp, qs2: "unseen" }));
  const hiddenFailures = compareToFloor(hidden, floor).failures;
  assert(hiddenFailures.some((f) => /^catch: measured over 8/.test(f)) && hiddenFailures.some((f) => /^unseen errors: 1/.test(f)) && hiddenFailures.some((f) => /had right and this run has wrong: qs2/.test(f)), "an error that stopped being retrieved fails by population, by the unseen ceiling and by name, though the rate stayed 1");
  const lostLine = scoreArm(fakeObservation("default", { ...exp, mz7: "dropped" }, { uncite: ["mz2"] }));
  const lostLineFailures = compareToFloor(lostLine, floor).failures;
  assert(lostLineFailures.some((f) => /^coverage: measured over 27/.test(f)) && lostLineFailures.some((f) => /^coverage: 0\.963 \(26\/27\) is below/.test(f)), `a lost citation behind a changed line count fails on the ratio too, not only on the population (${lostLineFailures.join("; ")})`);
  const mutant = scoreArm(fakeObservation("default", { ...exp, mz3: "dropped" }));
  const failures = compareToFloor(mutant, floor).failures;
  // The dropped line is also one citation fewer, so coverage's population moves too, and the item is named.
  assert(failures.some((f) => /^survival: .* below the recorded/.test(f)) && failures.some((f) => /has wrong: mz3; re-record/.test(f)) && failures.every((f) => /^(survival|coverage|items)/.test(f)), `one planted fact dropped from its deliverable fails the survival floor (${failures.join("; ")})`);
  assert(compareToFloor(plainError, floor).failures.some((f) => /^catch:/.test(f)), "an error stated plain fails the catch floor");
  assert(compareToFloor(uncited, floor).failures.some((f) => /^coverage:/.test(f)), "an uncited line fails the coverage floor");
  const better = scoreArm(fakeObservation("default", { ...exp, qs1: "plain" }));
  const betterResult = compareToFloor(better, floor);
  assert(betterResult.failures.length === 0 && betterResult.notes.some((n) => /^survival: .* above the recorded/.test(n)) && betterResult.notes.some((n) => /had wrong: qs1/.test(n)), "a rate above the floor passes with a note to re-record; the floor is a floor");
  const empty = scoreArm({ ...fakeObservation("default", exp), deliverables: [] });
  assert(compareToFloor(empty, floor).failures.some((f) => /^coverage: measured over 0/.test(f)), "a run with no lines is not the recorded population");
  assert(compareToFloor(empty, { ...floor, coverage: { n: 0, of: 0 } }).failures.some((f) => /^coverage: nothing to measure/.test(f)), "a rate with nothing under it never passes silently");
  const blindRun = scoreArm(fakeObservation("default", Object.fromEntries(ITEMS.map((it) => [it.id, "plain" as const])), { reader: "blind" }));
  assert(blindRun.catch.n === 0 && blindRun.catch.of === errors && blindRun.survival.n === salient, "the blind reader catches nothing and states everything — the floor's teeth");
  const recorded = readBaseline();
  assert(recorded !== undefined && recorded.floor.survival.of > 0 && recorded.floor.catch.of > 0 && recorded.floor.coverage.of > 0 && Array.isArray(recorded.floor.right) && recorded.floor.right.length === recorded.floor.survival.n + recorded.floor.catch.n, "baselines.json carries a write_path floor as counts and the items behind them");
  // A record missing the ceiling would compare `n > undefined`, false, and the check pass 1 added would be gone without a word.
  assert(recorded !== undefined && typeof recorded.floor.unseenErrors === "number", "…and the unseen-errors ceiling as a number");
  assert(recorded !== undefined && typeof recorded.arms.default?.unseen_errors === "number" && typeof recorded.arms.default?.chars === "number" && typeof recorded.paired.judge?.facts?.p === "number" && typeof recorded.paired.judge?.mixed_p === "number", "…and the arms' and paired sections in the shape sectionFrom writes");
  assert(compareToFloor(def, { ...floor, unseenErrors: undefined as unknown as number }).failures.length === 0 && compareToFloor(hidden, floor).failures.some((f) => /^unseen errors/.test(f)), "the reader trusts the record's shape, which is why the shape is held above");
  assert(recorded !== undefined && recorded.reader_k === READER_K && recorded.corpus === corpusLabel(), "the record names this corpus and the reader's k");
  const re = recorded?.eligible;
  assert(re !== undefined && re.floor.survival.of > 0 && re.floor.catch.of > 0 && Array.isArray(re.floor.right) && re.floor.right.length === re.floor.survival.n + re.floor.catch.n && typeof re.floor.unseenErrors === "number",
    "baselines.json carries the eligible reader's floor as counts, the items behind them and its unseen ceiling (SMD-3900 PR 4)");
  assert(re !== undefined && typeof re.facts.p === "number" && typeof re.errors.p === "number" && typeof re.mixed_p === "number" && re.helped.length === re.facts.helped + re.errors.helped && re.hurt.length === re.facts.hurt + re.errors.hurt
    && typeof recorded?.arms["default (eligible reader)"]?.left_out_facts === "number" && typeof recorded?.arms["default (eligible reader)"]?.left_out_errors === "number", "…and its pair against the labelled reader, by item, with the arm's left-out facts and errors");
  // Review pass 1: what the record writes, from a run of known answer (a wrong field passed the typeof rows above).
  const written = sectionFrom({ scores: [def], paired: [], caught: {}, blind: blindRun, eligible: eligibleRun, eligiblePair: pe });
  const wroteRow = written.arms["default (eligible reader)"], wroteSec = written.eligible!;
  assert(wroteRow?.left_out_facts === 5 && wroteRow?.left_out_errors === 3 && wroteRow?.survival === 0.741 && wroteRow?.catch === 0.556 && wroteRow?.contested === 0 && written.arms["default (blind reader)"]?.left_out_facts === undefined,
    "the record writes the eligible reader's row from its score: left out 5 facts and 3 errors, its rates; another reader's row carries no left-out count");
  assert(wroteSec.mixed_p === 0.375 && wroteSec.facts.p === 1 && wroteSec.errors.p === 0.125 && wroteSec.facts.helped === 1 && wroteSec.facts.hurt === 0 && wroteSec.errors.helped === 0 && wroteSec.errors.hurt === 4 && wroteSec.left_out.join() === "hs1,ln2,md1,pw1,qs1,sf1,tm1,zp1" && wroteSec.helped.join() === "zp2" && wroteSec.hurt.join() === "md2,pw2,qs2,sf2" && wroteSec.floor.right.join() === floorOf(eligibleRun).right.join(),
    "…and its section from its pair: each p its own, the items sorted, what the mode left out by id, the floor its score's");
  // Review pass 2: every field of the row and the section, from a score and a pair whose every value differs from
  // every other (on the corpus several are equal, 0 and 0, so a field read from its neighbour passed).
  const odd: ArmScore = { ...eligibleRun, survival: { ...eligibleRun.survival, unseen: 7 }, catch: { ...eligibleRun.catch, unseen: 2 }, coverage: { n: 3, of: 4 }, returned: 11, chars: 13 };
  const oddPair: Paired = { ...pe, helped: ["zp2", "a0"], facts: { helped: 1, hurt: 2, p: 0.11111 }, errors: { helped: 3, hurt: 4, p: 0.22222 }, p: 0.33333 };
  assert(JSON.stringify(armRow(odd)) === JSON.stringify({ survival: 0.741, catch: 0.556, coverage: 0.75, contested: 0, left_out_facts: 5, left_out_errors: 3, unseen_errors: 2, returned: 11, chars: 13 }),
    `the row holds each field from its own source: coverage its own rate, unseen the errors' (2) not the facts' (7) (${JSON.stringify(armRow(odd))})`);
  const oddSec = eligibleSection(odd, oddPair);
  assert(JSON.stringify({ ...oddSec, floor: undefined }) === JSON.stringify({ floor: undefined, facts: { helped: 1, hurt: 2, p: 0.111 }, errors: { helped: 3, hurt: 4, p: 0.222 }, mixed_p: 0.333, helped: ["a0", "zp2"], hurt: ["md2", "pw2", "qs2", "sf2"], left_out: ["hs1", "ln2", "md1", "pw1", "qs1", "sf1", "tm1", "zp1"] })
      && JSON.stringify(oddSec.floor) === JSON.stringify(floorOf(odd)),
    `…and the section each count and p from its own source, the items sorted (${JSON.stringify({ ...oddSec, floor: undefined })})`);
  assert(compareToFloor(eligibleRun, floorOf(eligibleRun)).failures.length === 0 && compareToFloor(scoreArm(fakeObservation("default", { ...expE, zp2: "left_out" }, { reader: "eligible" })), floorOf(eligibleRun)).failures.some((f) => /has wrong: zp2/.test(f)),
    "the eligible reader's floor fails by name when the mode starts leaving out a fact it kept");

  const rendered = renderReport([def, noJudge], [p2], caught);
  assert(/^arm\s+reader\s+survival/.test(rendered) && /judge\s+0\/6\s+0\.031\s+3\/0\s+0\.250\s+0\.508/.test(rendered) && /qs2\s+wrong_number\s+judge/.test(rendered), "the report renders the arms, the paired row with a p per population, and the attribution");
  assert(argumentProblem([]) === null && argumentProblem(["--gate"]) === null && argumentProblem(["--only", "-judge"]) === null, "the four modes and the report parse");
  assert(/^unknown argument bogus/.test(argumentProblem(["bogus"]) ?? "") && /^unknown argument default/.test(argumentProblem(["--record", "default"]) ?? ""), "a stray word is refused, even one that would be an arm name");
  assert(/^one mode at a time/.test(argumentProblem(["--gate", "--record"]) ?? "") && /^one mode at a time/.test(argumentProblem(["--gate", "--only", "default"]) ?? ""), "two modes are refused");
  assert(/read once$/.test(argumentProblem(["--only", "default", "--only", "-judge"]) ?? "") && /read once$/.test(argumentProblem(["--gate", "--gate"]) ?? ""), "a mode flag given twice is refused as two flags, not read once");
  assert(/alone it would run everything/.test(argumentProblem(["--only"]) ?? "") && /not "--gate"/.test(argumentProblem(["--only", "--gate"]) ?? "") && /not "bogus"/.test(argumentProblem(["--only", "bogus"]) ?? ""), "--only without a real arm is refused by name");
  const gateOnly = renderReport([def], [], {});
  assert(/not measured in this run/.test(gateOnly) && !/more than one/.test(gateOnly), "with no mechanism arm run, the report says so and attributes nothing");
  const withEligible = renderReport([def, eligibleRun], [], {}, ITEMS, pe);
  assert(withEligible.includes(`\nfacts +/− 1/0 p 1.000 · errors +/− 0/4 p 0.125 · mixed p 0.375\n  helped: zp2\n  hurt:   ${pe.hurt.join(", ")}\n  unpaired: none`) && pe.hurt.length === 4 && /default\s+eligible\s.*\s+0\s+5\/3\s+0\s/.test(withEligible) && !/the eligible reader against/.test(gateOnly),
    "the report renders the eligible reader's row with its left-out facts and errors, and its pair by population and by every item, only where it ran");

  report();
}

// ── Modes ───────────────────────────────────────────────────────────────────

if (has("--self-check")) {
  selfCheck();
} else {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error(`DATABASE_URL is not set. Try: ../db/with-postgres.sh bun eval-write-path.ts${args.length ? " " + args.join(" ") : ""}`);
    process.exit(2);
  }
  // The corpus's own shape first, in every mode that runs it: the record is
  // what the gate later trusts, and neither may measure a corpus the rules
  // refuse (the self-check runs in another job).
  const problems = corpusProblems();
  if (problems.length) { console.error(`the corpus breaks its shape rules:\n  ${problems.join("\n  ")}`); process.exit(1); }
  const only = valueOf("--only");
  if (only !== undefined) {
    const obs = await runArm(url, only as Arm, "labels");
    const s = scoreArm(obs);
    console.log(renderReport([s], [], {}));
    console.log(JSON.stringify(obs, null, 1));
    process.exit(0);
  }
  const gate = has("--gate");
  console.log(`write-path eval: ${corpusLabel()}, stub dim ${STUB_DIM}; one process per arm${gate ? "; the gate runs the default arm and the blind and eligible readers" : ""}\n`);
  const run = await runAll(url, gate ? ["default"] : ARMS);
  console.log("");
  console.log(renderReport([...run.scores, run.blind, run.eligible], run.paired, run.caught, ITEMS, run.eligiblePair));
  if (has("--record")) {
    const all = JSON.parse(readFileSync(BASELINES, "utf8")) as Record<string, unknown>;
    all.write_path = sectionFrom(run);
    writeFileSync(BASELINES, JSON.stringify(all, null, 2) + "\n");
    console.log(`\nwrote the write_path section of ${BASELINES}`);
  }
  if (has("--gate")) {
    const recorded = readBaseline();
    if (!recorded) { console.error("\nbaselines.json has no write_path section; run --record once."); process.exit(2); }
    const { assert, report } = createAssert();
    const f = recorded.floor;
    console.log(`\n[gate] the default arm against the recorded floor (survival ${f.survival.n}/${f.survival.of}, catch ${f.catch.n}/${f.catch.of}, coverage ${f.coverage.n}/${f.coverage.of}, ${f.unseenErrors} error(s) unseen)`);
    assert(recorded.reader_k === READER_K && recorded.corpus === corpusLabel(), `the floor was recorded on this corpus at this k (recorded "${recorded.corpus}", k=${recorded.reader_k}; this corpus reads "${corpusLabel()}", k=${READER_K}) — re-record with \`../db/with-postgres.sh bun eval-write-path.ts --record\` if the change is meant`);
    const def = defaultArm(run.scores);
    const { failures, notes } = compareToFloor(def, f);
    assert(failures.length === 0, `the default arm holds the floor${failures.length ? `: ${failures.join("; ")}` : ""}`);
    for (const n of notes) console.log(`  note: ${n}`);
    const blindCatch = ratio(run.blind.catch), ownCatch = ratio(def.catch), floorCatch = ratio(f.catch);
    assert(blindCatch !== null && ownCatch !== null && floorCatch !== null && blindCatch < floorCatch && blindCatch < ownCatch,
      `the floor has teeth: a reader that ignores every label catches ${blindCatch === null ? "n/a" : (100 * blindCatch).toFixed(0) + "%"}, below the recorded ${floorCatch === null ? "n/a" : floorCatch.toFixed(3)} and below this run's labelled reader`);
    assert(run.blind.survival.n >= def.survival.n, "…and states at least as many facts plain, so the labels are what the catch costs");
    // SMD-3900 PR 4: the eligible reader holds its own floor, so a change to the rule or the mode that moves the
    // measured number fails here by name and is re-recorded on purpose.
    const ef = recorded.eligible?.floor;
    assert(ef !== undefined, "baselines.json's write_path section carries the eligible reader's floor; re-record with `../db/with-postgres.sh bun eval-write-path.ts --record`");
    if (ef) {
      console.log(`[gate] the eligible reader against its recorded floor (survival ${ef.survival.n}/${ef.survival.of}, catch ${ef.catch.n}/${ef.catch.of}, coverage ${ef.coverage.n}/${ef.coverage.of}, ${ef.unseenErrors} error(s) unseen)`);
      const held = compareToFloor(run.eligible, ef);
      assert(held.failures.length === 0, `the eligible reader holds its floor${held.failures.length ? `: ${held.failures.join("; ")}` : ""}`);
      for (const n of held.notes) console.log(`  note (eligible reader): ${n}`);
      // The measured number is the pair, by item: held exactly, since a floor passes an improvement and the pair has no
      // better direction to pass. So an improvement in EITHER reader moves the pair and fails here until re-recorded
      // (review pass 1: the floor's note above then names it, and this row says what moved).
      const ep = run.eligiblePair, rp = recorded.eligible!;
      const now = `helped ${[...ep.helped].sort().join(",") || "none"}, hurt ${[...ep.hurt].sort().join(",") || "none"}`;
      const then = `helped ${rp.helped.join(",") || "none"}, hurt ${rp.hurt.join(",") || "none"}`;
      assert(now === then, `the eligible reader's pair against the labelled one is the recorded one (${now}${now === then ? "" : `; recorded ${then} — re-record if the change is meant`})`);
      // Review pass 1: the rest of what the record keeps of this reader — its partition (left out, facts and errors
      // apart, and by item; unseen), cost and the pair's counts and p — held exactly too, so a run that moves what the
      // mode left out without moving who is right, or a record edited by hand or left stale, fails here. A writer that
      // writes a field wrong writes it wrong on both sides: the self-check's rows of known answer hold that (pass 2).
      const diffs = (a: Record<string, unknown>, b: Record<string, unknown>) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
      const rowNow = armRow(run.eligible), rowThen = recorded.arms[armKey(run.eligible)] ?? {};
      const secNow = eligibleSection(run.eligible, ep);
      const rowDiff = diffs(rowNow, rowThen), secDiff = diffs(secNow, rp);
      assert(rowDiff.length === 0 && secDiff.length === 0,
        `the eligible reader's row and section are the recorded ones${rowDiff.length || secDiff.length ? ` (differ: ${[...rowDiff.map((k) => `row ${k} ${JSON.stringify(rowNow[k as keyof typeof rowNow])} recorded ${JSON.stringify((rowThen as Record<string, unknown>)[k])}`), ...secDiff.map((k) => `section ${k}`)].join("; ")} — re-record if the change is meant)` : ""}`);
    }
    report();
  }
}
