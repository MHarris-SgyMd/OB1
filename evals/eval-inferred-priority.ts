#!/usr/bin/env bun
/**
 * eval-inferred-priority.ts — does the priority a capture infers agree with the operator's reading? (SMD-3670 PR 2.)
 *
 * PR 1 has a capture ask the metadata model for the level and the due day its text states, and states them inferred
 * (tier 4), which nothing ranks on until this measurement clears the bar pre-registered in evals/inferred-priority.ts.
 * The rules, the draw, the sheet, the score and the bar are that file's; this one runs them.
 *
 *   bun eval-inferred-priority.ts --self-check
 *       Every rule against hand-known answers, the registration against its hash, and the committed fixture, when
 *       there is one, against its shape. No database, no model.
 *
 *   bun eval-inferred-priority.ts --print-sql
 *       The SQL that lists the population — every current thought written through the capture path, one JSON line
 *       each (id, capture time, writer, text) — for a brain whose database only a container reaches:
 *         podman exec open-brain-postgres-1 psql -U postgres -d openbrain -At -c "<that SQL>" > ~/.cache/<dir>/texts.jsonl
 *       It holds every text, so it lives outside any repo: the eval refuses a texts file in a git work tree.
 *
 *   bun eval-inferred-priority.ts --run <run.jsonl> (--texts <texts.jsonl> | with DATABASE_URL)
 *       The shipped inferPriority over every text, at its own capture time, through the egress gate and the
 *       metadata model the environment names (OB1_LLM_BASE_URL, OB1_METADATA_MODEL, OB1_LLM_LOCAL). One line per
 *       id, appended, so a stopped run resumes; a call the provider failed is left out, to be retried by the next
 *       run, never recorded as reading nothing. The file holds the model's phrases, so it must sit outside any repo.
 *       --shard k/n takes every n-th text from the k-th, so n runs started together share the file.
 *
 *   bun eval-inferred-priority.ts --draw <run.jsonl> --sheet <sheet.md> [--answers <replies.txt>] (--texts <texts.jsonl> | with DATABASE_URL)
 *       Prints the population by writer, then draws the sample (DRAW: 60 calls and 60 others), shuffled, as a
 *       labelling sheet: each text and its capture day, never the model's call. Beside it, a reply file (one
 *       `NNN <id> | level | due` line per item; the sheet's name with .replies.txt by default) a rater may fill instead
 *       of the sheet. Prints the sheet's size, a reading estimate and its long items. Outside any repo too. Copy both
 *       once per rater.
 *
 *   bun eval-inferred-priority.ts --freeze <run.jsonl> <gold> <second> --note "<who labelled, when>"
 *       The two raters' filled sheets or reply files, and the run → fixtures/inferred-priority.json (ids and numbers
 *       only). Refuses a sheet with a blank or unreadable answer, one that is not the draw, or a captured day that is
 *       not the run's, and refuses everything at a registration other than the pinned one.
 *
 *   bun eval-inferred-priority.ts --run <dev-run.jsonl> --only-fixture --texts <texts.jsonl>
 *   bun eval-inferred-priority.ts --dev <dev-run.jsonl>
 *       A development check (SMD-4226): the shipped prompt over the committed fixture's texts alone, then scored
 *       against its frozen labels. No verdict: those items were drawn from v1's calls. Prints private phrases.
 *
 *   bun eval-inferred-priority.ts
 *       The report from each fixture, SMD-4226's once frozen: each half's precision, per writer, High where none was
 *       read, the misses, the κ between the raters, and the verdict against the bar. No database, no model.
 *
 * SMD-4226 PR 2 measures prompt v2 under a second registration (inferred-priority-v2.ts): `--measure smd-4226` before
 * --print-sql, --run, --draw, --freeze or the report takes its frame (the capture path, less the 173 texts already
 * read and their successors), its draw, its conventions and its fixture (fixtures/inferred-priority-v2.json). Its run
 * refuses --shard (one request at a time), refuses an empty population, rewrites its file only with --prune (keeping
 * the file before), and is refused once pilot round 1 is drawn: from then on every step reads only the run that round
 * was drawn from, by its digest, and the pin names it. Before its pin, a pilot:
 *
 *   bun eval-inferred-priority.ts --measure smd-4226 --pilot <run.jsonl> --round <n> --sheet <sheet.md> --texts <texts.jsonl>
 *       Draws pilot round n (5 calls and 5 others, by n alone, less every earlier round's items) as a sheet and a reply
 *       file, and records it as drawn in fixtures/inferred-priority-v2-pilot.json. Commit that, then run the same
 *       command again: only then does it print the sheet and its reply file (and again later, keeping a filled reply
 *       file).
 *
 *   bun eval-inferred-priority.ts --measure smd-4226 --pilot-freeze <run.jsonl> <gold> <second> --round <n> --note "<who, when>"
 *       Records round n's labels, both κ and the gate, and names each item the raters split on: commit it again. A
 *       round that fails, or is abandoned by amending the conventions before its freeze, is followed by amended
 *       conventions and round n+1.
 *
 *   bun eval-inferred-priority.ts --measure smd-4226 --pin-values <run.jsonl>
 *       Once a round passes under the conventions as they stand: the PILOT_DIGEST and PINNED_RUN lines to paste over
 *       the two that read null in inferred-priority-v2.ts, and the REGISTERED_V2 line they make. Only then do --draw
 *       and --freeze (once) run.
 */

import { SQL } from "bun";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssert } from "../db/test-support.ts";
import { resolveEmbedConfig, type EmbedEnv } from "../server-portable/embed.ts";
import * as inferModule from "../server-portable/priority-infer.ts";
import { forWriter, INFER_PROMPT_VERSION, INFERRED_CEILING, inferPriority, type Inferred } from "../server-portable/priority-infer.ts";
import {
  BAR, CAPTURES_SQL, CEILING, CONVENTIONS, DRAW, LEVEL_WORDS, MIN_CALLS, callOf, dayOffset, drawSample, dueCategory, dueRead, fromFixture, isCall, kappa,
  isSheet, levelCategory, levelRead, parseAnswers, parseSheet, readAnswer, registeredSection, renderAnswers, registrationDigits, registrationHash, renderSheet, score, toFixture, verdict,
  SHEET_3670, utcDay, writerKey, type Call, type Fixture, type Item, type Label, type Score, type Share, type SheetFor,
} from "./inferred-priority.ts";
import {
  CAPTURES_SQL_V2, CONVENTIONS_V2, DRAW_V2, DUE_LIST_BOUND, FRAME_MARK, PILOT, PILOT_DIGEST, SEEN_DIGEST, conventionsDigest, conventionsIn, conventionsStamp, digest16, dueReadBounded,
  barredConventions, behaviourDigest, fromDigits, frozen, idsDigest, PINNED_RUN, pilotGate, runDigest, pilotIds, pilotProblems, pilotSeed, registrationHashV2, seenOrAfter, toDigits,
  type PilotFixture, type PilotRound,
} from "./inferred-priority-v2.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const FIXTURE = join(HERE, "fixtures", "inferred-priority.json");
const FIXTURE_V2 = join(HERE, "fixtures", "inferred-priority-v2.json");
const PILOT_FIXTURE = join(HERE, "fixtures", "inferred-priority-v2-pilot.json");
const SEEN_FIXTURE = join(HERE, "fixtures", "inferred-priority-seen.json");

/**
 * The registration this measurement was decided on: inferred-priority.ts's registered section, hashed. Pinned before
 * the sheet was drawn (2026-11-10); a change to the section is a new registration, and a verdict holds only at the
 * one its fixture records.
 */
export const REGISTERED = "1239b47ca93a5870";

/** The prompt version the committed fixture measured (SMD-3670 PR 2). A later prompt is measured by a new registration (SMD-4226). */
export const MEASURED_PROMPT_VERSION: number = 1;

/**
 * SMD-4226 PR 2's registration: inferred-priority-v2.ts's registered section, hashed. Null until the pin, which
 * follows a pilot round that passed under the conventions as they stand (selfCheck holds that order).
 */
export const REGISTERED_V2: string | null = null;

/** The prompt version SMD-4226 PR 2 measures. */
export const MEASURED_PROMPT_VERSION_V2: number = 2;

/**
 * A measurement this runner drives: SMD-3670 PR 2's (the default) or SMD-4226 PR 2's (`--measure smd-4226`). Each has
 * its own registration, population, draw, sheet and fixture; both share the score, the verdict and the bar.
 */
export type Measure = {
  key: "smd-3670" | "smd-4226";
  sheet: SheetFor;
  sql: string;
  draw: { calls: number; others: number; seed: string };
  /** The pinned registration, and this tree's. */
  registered: string | null;
  hash: () => string;
  fixture: string;
  /** Whether the measured run must be made one request at a time: the local 7B is not bit-stable answering several at once (SMD-4226 PR 1). */
  oneAtATime: boolean;
};

export const M3670: Measure = {
  key: "smd-3670", sheet: SHEET_3670, sql: CAPTURES_SQL, draw: DRAW, registered: REGISTERED, hash: () => registrationHash(),
  fixture: FIXTURE, oneAtATime: false,
};
export const M4226: Measure = {
  key: "smd-4226", sheet: { title: "SMD-4226 PR 2", conventions: CONVENTIONS_V2, stamp: conventionsStamp() }, sql: CAPTURES_SQL_V2, draw: DRAW_V2, registered: REGISTERED_V2,
  hash: () => registrationHashV2(), fixture: FIXTURE_V2, oneAtATime: true,
};

/** The ids SMD-4226's frame leaves out as already read: SMD-3670's fixture's items and its probe's. */
export function seenIds(fixture: Fixture, seen: { probe: string[] }): Set<string> {
  return new Set([...Object.keys(fixture.items), ...seen.probe]);
}

/** The committed record of SMD-4226's pilot, or null before its first round. */
const readPilot = (): PilotFixture | null => (existsSync(PILOT_FIXTURE) ? (JSON.parse(readFileSync(PILOT_FIXTURE, "utf8")) as PilotFixture) : null);

/** The ids a measure's frame leaves out of its run (SEEN for SMD-4226; none for SMD-3670). */
function runExcluded(m: Measure): Set<string> {
  if (m.key === "smd-3670") return new Set();
  const seen = seenIds(JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture, JSON.parse(readFileSync(SEEN_FIXTURE, "utf8")) as { probe: string[] });
  if (idsDigest(seen) !== SEEN_DIGEST) throw new Error(`the seen ids digest to ${idsDigest(seen)}, not the registered ${SEEN_DIGEST}`);
  return seen;
}

/** One line of a texts file: a thought as the population lists it. */
type Text = { id: string; at: string; writer: string; text: string; frame?: string; ancestors?: string[] };
/** One line of a run file: the model's call on a thought, with the phrases it read (which are why the file stays private). */
type RunLine = {
  id: string; at: string; writer: string; call: Call; level_phrase: string | null; due_phrase: string | null; ms: number; prompt_version: number;
  /** The model, its endpoint, its temperature and its reasoning setting, as modelOf writes them: `model@base t=temperature r=reasoning` (absent on lines from before review pass 1; without ` r=` on lines from before SMD-4226 PR 2). */
  model?: string;
  /** The inference's own source (priority-infer.ts: the prompt and the guards), hashed, so drafts under one version never mix (SMD-4226 review pass 1). */
  infer_hash?: string;
  /** The run's shard, `k/n`: n runs answered at once (absent on lines from before SMD-4226 PR 2). */
  shard?: string;
  /** The text the call was made on, digested (absent before SMD-4226 PR 2's review pass 2), so a thought edited in place since is caught. */
  text_digest?: string;
  /** The measurement the run was made for (absent before SMD-4226 PR 2's review pass 5): one file never holds both. */
  measure?: string;
  /** The ids the thought supersedes, at any remove (SMD-4226's SQL lists them), so a pilot item's successor is left out of later rounds and the main draw (review pass 4). */
  ancestors?: string[];
};

/** The first 12 hex digits of sha256 over priority-infer.ts as it stands: the prompt and every rule that reads its answer. */
export const inferHash = (): string => createHash("sha256").update(readFileSync(join(REPO, "server-portable", "priority-infer.ts"), "utf8").replace(/\r\n/g, "\n")).digest("hex").slice(0, 12);

/** The message inferPriority logs when the model's own answer was not JSON: the live capture states nothing then, so the run records nothing. */
export const NON_JSON = "inferPriority: model content was not valid JSON";

/**
 * What one call came to: the model's reading, or a fault to leave out of the run (to be retried, never recorded as
 * reading nothing). inferPriority answers null for a provider that failed (logged), an answer with no content (not
 * logged) and a non-JSON answer (logged as NON_JSON); readAnswer never answers null. So only NON_JSON's null is the
 * model's reading of nothing, and any other line it logs is a fault.
 */
export function outcomeOf(got: Inferred | null, threw: unknown, said: readonly string[]): { fault: string } | { got: Inferred | null } {
  if (threw !== null) return { fault: String(threw) };
  const fault = said.find((s) => /^inferPriority: /.test(s) && s !== NON_JSON);
  if (fault) return { fault };
  if (got === null && !said.includes(NON_JSON)) return { fault: "inferPriority answered nothing and logged nothing: an answer with no content" };
  return { got };
}

/**
 * One run line: the call as the capture would state it for the text's writer. The population is actor_kind agent alone
 * (CAPTURES_SQL), so a marked half is dropped as the capture drops an agent's (forWriter).
 */
export function runLineOf(t: Text, got: Inferred | null, ms: number, model: string, source: string, shard = "0/1", measure = "smd-3670"): RunLine {
  const at = new Date(t.at);
  return {
    id: t.id, at: t.at, writer: t.writer, call: callOf(forWriter(got, "agent"), at),
    level_phrase: got?.level?.phrase ?? null, due_phrase: got?.due?.phrase ?? null,
    ms, prompt_version: INFER_PROMPT_VERSION, model, infer_hash: source, shard, text_digest: digest16(t.text), measure,
    ...(t.ancestors ? { ancestors: t.ancestors } : {}),
  };
}

/**
 * A run's lines checked: no id twice, one prompt version (`version`: the tree's, or SMD-4226's registered v2), one
 * model and one inference source where recorded, and, when the population is given, all of it, nothing else, and no
 * text edited since its line. With `oneAtATime`, every line must say it was run as the only shard (`0/1`), carry its
 * text's digest and name SMD-4226.
 */
export function checkRunLines(lines: readonly RunLine[], population: readonly { id: string; text?: string }[] | null, oneAtATime = false, version: number = INFER_PROMPT_VERSION): string[] {
  const problems: string[] = [];
  if (oneAtATime) {
    const parallel = lines.filter((l) => l.shard !== "0/1");
    if (parallel.length) problems.push(`${parallel.length} lines were not run one request at a time (shard ${parallel[0].shard ?? "unrecorded"} first): this measurement runs unsharded`);
    const undigested = lines.filter((l) => l.text_digest === undefined);
    if (undigested.length) problems.push(`${undigested.length} lines record no text digest: run them again`);
    const others = lines.filter((l) => l.measure !== "smd-4226");
    if (others.length) problems.push(`${others.length} lines were run for ${others[0].measure ?? "an unrecorded measurement"}, not SMD-4226`);
  }
  if (population) {
    const textOf = new Map(population.flatMap((t) => (t.text === undefined ? [] : [[t.id, t.text] as const])));
    const moved = lines.filter((l) => l.text_digest !== undefined && textOf.has(l.id) && digest16(textOf.get(l.id)!) !== l.text_digest);
    if (moved.length) problems.push(`${moved.length} texts changed since the run (${moved[0].id.slice(0, 8)} first): a thought edited in place; run it again`);
  }
  const seen = new Set<string>(), twice = lines.filter((l) => seen.size === seen.add(l.id).size);
  if (twice.length) problems.push(`the run holds ${twice.length} ids twice (${twice[0].id.slice(0, 8)} first): shards started apart from each other overlap`);
  const versions = new Set(lines.map((l) => l.prompt_version));
  if (versions.size !== 1 || !versions.has(version)) problems.push(`the run holds prompt versions ${[...versions].join(", ")}, not ${version} alone`);
  const models = new Set(lines.map((l) => l.model ?? "unrecorded"));
  if (models.size > 1) problems.push(`the run mixes models: ${[...models].join("; ")}`);
  const sources = new Set(lines.map((l) => l.infer_hash ?? "unrecorded"));
  if (sources.size > 1) problems.push(`the run mixes the inference's source: ${[...sources].join("; ")} (a prompt or rule edited mid-run)`);
  if (population) {
    const have = new Set(lines.map((l) => l.id)), missing = population.filter((t) => !have.has(t.id));
    if (missing.length) problems.push(`the run lacks ${missing.length} of the population's ${population.length} texts: finish it with --run first, or (once SMD-4226's run is bound) give the texts file it was made from`);
    const members = new Set(population.map((t) => t.id)), gone = lines.filter((l) => !members.has(l.id));
    if (gone.length) problems.push(`the run holds ${gone.length} ids the population no longer does (${gone[0].id.slice(0, 8)} first): a thought superseded or removed since the run`);
  }
  return problems;
}

/**
 * The sheet for a run: the measure's draw over its lines less `excluded` and their successors (SMD-4226's pilot items),
 * each drawn text with its capture day. Pure, so the self-check can hold it blind.
 */
export function drawSheet(
  lines: readonly RunLine[], population: readonly Text[], m: Measure = M3670, excluded: ReadonlySet<string> = new Set(),
): { sheet: string; picked: { id: string; stratum: "call" | "other" }[]; short: string[] } {
  return sheetOf(lines.filter((l) => !seenOrAfter(l, excluded)), population, m.draw, m.sheet);
}

/** SMD-4226's pilot sheet for a round: PILOT's draw, by the round's own seed, over the run less every earlier round's items and their successors. */
export function pilotSheet(
  lines: readonly RunLine[], population: readonly Text[], round: number, earlier: ReadonlySet<string>,
): { sheet: string; picked: { id: string; stratum: "call" | "other" }[]; short: string[] } {
  return sheetOf(lines.filter((l) => !seenOrAfter(l, earlier)), population, pilotDraw(round), pilotSheetFor(round));
}

function sheetOf(lines: readonly RunLine[], population: readonly Text[], draw: Measure["draw"], sheetFor: SheetFor) {
  const { picked, short } = drawSample(lines, draw);
  const byId = new Map(population.map((t) => [t.id, t]));
  return { sheet: renderSheet(picked.map((p) => ({ id: p.id, at: new Date(byId.get(p.id)!.at), text: byId.get(p.id)!.text })), sheetFor), picked, short };
}

/**
 * A filled sheet's labels, refusing one with a problem of its own, an id outside the draw, a drawn item missing, or an
 * item whose captured day is not its run line's UTC day (its due days are counted from the day the sheet shows).
 */
export function sheetLabels(text: string, picked: readonly { id: string; at: string }[]): { labels: Map<string, Label>; problems: string[] } {
  const { labels, days, problems } = parseSheet(text);
  const drawn = new Set(picked.map((x) => x.id));
  for (const p of picked) {
    const shown = days.get(p.id);
    if (shown !== undefined && shown !== utcDay(new Date(p.at))) problems.push(`${p.id.slice(0, 8)}: captured ${shown} on the sheet, ${utcDay(new Date(p.at))} in the run`);
  }
  for (const id of labels.keys()) if (!drawn.has(id)) problems.push(`${id.slice(0, 8)} is not in the draw`);
  const absent = picked.filter((x) => !labels.has(x.id));
  if (absent.length) problems.push(`${absent.length} drawn items are not on the sheet`);
  return { labels, problems };
}

/**
 * A filled file's labels, tied to the draw: a sheet as sheetLabels reads it, or a reply file (renderAnswers's), each
 * item's due days counted from its run line's capture day, refusing an id outside the draw or a drawn item missing.
 */
export function filledLabels(text: string, picked: readonly { id: string; at: string }[]): { labels: Map<string, Label>; problems: string[] } {
  if (isSheet(text)) return sheetLabels(text, picked);
  const { labels, problems } = parseAnswers(text, new Map(picked.map((p) => [p.id, p.at])));
  const absent = picked.filter((x) => !labels.has(x.id));
  if (absent.length) problems.push(`${absent.length} drawn items are not in the reply file`);
  return { labels, problems };
}

/** The population's makeup by writer, printed before a draw: a frame read by a proxy (actor_kind) shows what it took. */
export function makeupLines(lines: readonly RunLine[]): string[] {
  const by = new Map<string, { n: number; calls: number }>();
  for (const l of lines) {
    const w = by.get(l.writer) ?? { n: 0, calls: 0 };
    w.n++;
    if (isCall(l.call)) w.calls++;
    by.set(l.writer, w);
  }
  return [...by].sort((a, b) => b[1].n - a[1].n || (a[0] < b[0] ? -1 : 1)).map(([w, x]) => `  ${w}: ${x.n} texts, ${x.calls} calls`);
}

/** An item this long is flagged before the sheet goes out: a rater should know it is coming, or skim it. */
export const LONG_ITEM_CHARS = 20_000;
/** A rough reading pace for the estimate, in characters a minute (about 200 words). */
export const READ_CHARS_PER_MIN = 1_000;

/** The drawn sheet's size: its characters, the median item, a reading estimate, and each item past LONG_ITEM_CHARS by number. */
export function sizeLines(texts: readonly string[]): string[] {
  const lengths = texts.map((t) => t.length), total = lengths.reduce((a, b) => a + b, 0);
  const median = [...lengths].sort((a, b) => a - b)[Math.floor(lengths.length / 2)] ?? 0;
  const long = lengths.flatMap((n, i) => (n > LONG_ITEM_CHARS ? [`item ${String(i + 1).padStart(3, "0")} (${n.toLocaleString("en-US")} characters)`] : []));
  const hours = (n: number) => (n / READ_CHARS_PER_MIN / 60).toFixed(1);
  const longChars = lengths.filter((n) => n > LONG_ITEM_CHARS).reduce((a, b) => a + b, 0);
  return [
    `sheet: ${lengths.length} items, ${total.toLocaleString("en-US")} characters, median item ${median.toLocaleString("en-US")}; about ${hours(total)} h to read every word at ${READ_CHARS_PER_MIN} characters a minute${long.length ? `, ${hours(longChars)} h of it the ${long.length} long items` : ""}`,
    ...(long.length ? [`  long items to skim or warn of: ${long.join(", ")}`] : []),
  ];
}

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

/**
 * Refuse a private file inside a git work tree: a texts file holds the text, a run file the model's phrases, and a
 * sheet both. Any work tree, not only this checkout: from a worktree, the canonical checkout is a repo too.
 */
export function outsideRepo(path: string, what: string): string {
  const abs = resolve(path);
  for (let d = dirname(abs); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) throw new Error(`${what} (${path}) is inside the git work tree at ${d}: it holds thought text, so it lives outside any repo`);
    if (dirname(d) === d) return abs;
  }
}

const readJsonl = <T>(path: string): T[] => readFileSync(path, "utf8").split("\n").filter((l) => l.trim().startsWith("{")).map((l) => JSON.parse(l) as T);

/** The measure `--measure` names: SMD-3670's by default. */
export function measureOf(raw: string | undefined): Measure {
  if (raw === undefined || raw === "smd-3670") return M3670;
  if (raw === "smd-4226") return M4226;
  throw new Error(`--measure ${raw}: smd-3670 or smd-4226`);
}
const measure = (): Measure => measureOf(flag("measure"));

/**
 * The population's texts: from a texts file (pulled with the measure's --print-sql), or from DATABASE_URL in a
 * read-only session, less the ids the measure's frame leaves out. A texts file pulled once keeps a measurement's
 * population still while captures land.
 */
async function texts(m: Measure): Promise<Text[]> {
  const excluded = runExcluded(m);
  const file = flag("texts");
  let all: Text[];
  if (file) all = readJsonl<Text>(outsideRepo(file, "the texts file"));
  else {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("give --texts <texts.jsonl> or DATABASE_URL");
    const sql = new SQL({ url, max: 1, connection: { default_transaction_read_only: "on" } });
    try {
      all = ((await sql.unsafe(m.sql)) as { json_build_object: string }[]).map((r) => JSON.parse(r.json_build_object) as Text);
    } finally {
      await sql.close();
    }
  }
  return populationOf(m, all, excluded);
}

/** A measure's population, refused when empty: a texts file that failed to pull, or holds the SQL rather than its rows (review pass 4). Pure. */
export function populationOf<T extends { id: string; frame?: string; ancestors?: string[] }>(m: Measure, all: T[], excluded: ReadonlySet<string>): T[] {
  const population = frameOf(m, all, excluded);
  if (population.length === 0) throw new Error(`the population is empty (${all.length} lines read): a texts file that failed to pull, or holds the SQL rather than its rows?`);
  return population;
}

/** A measure's population from what its SQL listed: the frame checked, less every seen text and its successors. Pure. */
export function frameOf<T extends { id: string; frame?: string; ancestors?: string[] }>(m: Measure, all: T[], excluded: ReadonlySet<string>): T[] {
  return framed(m, all).filter((t) => !seenOrAfter(t, excluded));
}

/** A population checked against its measure's frame: SMD-4226's lines must carry FRAME_MARK, so a texts file pulled with SMD-3670's SQL is refused (review pass 1). */
export function framed<T extends { frame?: string }>(m: Measure, all: T[]): T[] {
  if (m.key !== "smd-4226") return all;
  const off = all.filter((t) => t.frame !== FRAME_MARK);
  if (off.length) throw new Error(`${off.length} of the ${all.length} texts are not SMD-4226's frame (frame ${off[0].frame ?? "unmarked"} first): pull them with --measure smd-4226 --print-sql`);
  return all;
}

// ── --run ─────────────────────────────────────────────────────────────────────

/**
 * A run's shard, `k/n` (k from 0): every n-th text still to run, from the k-th, so n runs started together over one
 * file take disjoint texts and the provider answers n at a time. No flag is the whole run, 0/1.
 */
export function shardOf(raw: string | undefined): [number, number] {
  if (raw === undefined) return [0, 1];
  const m = /^(\d+)\/(\d+)$/.exec(raw);
  if (!m || Number(m[2]) < 1 || Number(m[1]) >= Number(m[2])) throw new Error(`--shard ${raw}: write k/n, 0 <= k < n`);
  return [Number(m[1]), Number(m[2])];
}

/** A measure's shard, refused when the measure runs one request at a time and `--shard` asks for more. */
export function shardFor(m: Measure, raw: string | undefined): [number, number] {
  const [k, n] = shardOf(raw);
  if (m.oneAtATime && n > 1) throw new Error(`--shard ${raw}: ${m.key}'s run is made one request at a time`);
  return [k, n];
}

/**
 * A run file checked against its population before more is appended: the lines kept, and those dropped to be run
 * again, for an id the population no longer holds or a text edited since its line. Refuses lines of another source or
 * model than this run's, which no repair makes one run (review pass 3). Pure.
 */
export function pruneRun(lines: readonly RunLine[], population: readonly { id: string; text: string }[], source: string, model: string): { kept: RunLine[]; gone: number; changed: number } {
  const other = lines.find((l) => l.infer_hash !== source || l.model !== model);
  if (other) throw new Error(`the run file holds lines of inference source ${other.infer_hash ?? "unrecorded"} and model ${other.model ?? "unrecorded"}, not this run's ${source} and ${model}: start a new run file`);
  const textOf = new Map(population.map((t) => [t.id, t.text]));
  let gone = 0, changed = 0;
  const kept = lines.filter((l) => {
    if (!textOf.has(l.id)) { gone++; return false; }
    if (l.text_digest !== digest16(textOf.get(l.id)!)) { changed++; return false; }
    return true;
  });
  return { kept, gone, changed };
}

/** A run's model, as its lines record it: the metadata model, its endpoint, its temperature and its reasoning setting (review pass 4). */
export const modelOf = (cfg: { metadataModel: string; chat: { base: string }; metadataTemperature: unknown; metadataReasoning: Record<string, unknown> }): string =>
  `${cfg.metadataModel}@${cfg.chat.base} t=${cfg.metadataTemperature} r=${JSON.stringify(cfg.metadataReasoning)}`;

async function run(out: string, m: Measure): Promise<void> {
  const path = outsideRepo(out, "the run file");
  if (m.key === "smd-4226" && borrowedProblem()) throw new Error(borrowedProblem()!);
  if (m.key === "smd-4226" && m.registered !== null) throw new Error("SMD-4226's registration is pinned: its run is final, and --run would change the lines its draw reads (review pass 4)");
  if (m.key === "smd-4226" && (readPilot()?.rounds.length ?? 0) > 0) throw new Error("SMD-4226's pilot has drawn from the run: the run is bound to it, and --run would change the lines its rounds were drawn from (review pass 5)");
  const cfg = resolveEmbedConfig(process.env as EmbedEnv);
  const model = modelOf(cfg), source = inferHash();
  const population = await texts(m);
  let existing = existsSync(path) ? readJsonl<RunLine>(path) : [];
  const foreign = existing.find((l) => (l.measure ?? "smd-3670") !== m.key);
  if (foreign) throw new Error(`the run file holds lines run for ${foreign.measure ?? "smd-3670"}, not ${m.key}: --measure ${foreign.measure ?? "smd-3670"}, or a new run file`);
  if (m.oneAtATime && existing.length) {
    const { kept, gone, changed } = pruneRun(existing, population, source, model);
    if (gone || changed) {
      if (!args.includes("--prune"))
        throw new Error(`${gone} lines name thoughts this population doesn't hold and ${changed} texts changed since their lines: check the texts file, then --prune to drop them (kept in a backup) and run them again`);
      const backup = `${path}.before-prune-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      writeFileSync(backup, existing.map((l) => JSON.stringify(l) + "\n").join(""), { mode: 0o600 });
      writeFileSync(path, kept.map((l) => JSON.stringify(l) + "\n").join(""), { mode: 0o600 });
      console.log(`dropped ${gone} lines the population no longer holds and ${changed} whose text changed, to run again (the file before: ${backup})`);
    }
    existing = kept;
  }
  const done = new Set(existing.map((l) => l.id));
  const [k, n] = shardFor(m, flag("shard"));
  if (args.includes("--only-fixture") && m.key !== "smd-3670") throw new Error("--only-fixture is SMD-3670's development check");
  const only = args.includes("--only-fixture") ? new Set(Object.keys((JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture).items)) : null;
  const todo = population.filter((t) => (only === null || only.has(t.id)) && !done.has(t.id)).filter((_, i) => i % n === k);
  console.log(`model ${model}; ${done.size} done, ${todo.length} to run`);
  let failed = 0;
  for (const [j, t] of todo.entries()) {
    const at = new Date(t.at), t0 = performance.now();
    // What inferPriority logs is caught here, so outcomeOf can tell a fault (left out, to be retried) from the
    // model's own reading of nothing.
    const said: string[] = [];
    const log = console.error;
    console.error = (...xs: unknown[]) => { said.push(xs.map(String).join(" ")); };
    let got: Inferred | null = null, threw: unknown = null;
    try {
      // The subject as the live capture gives it: the writing key's name as the actor (core/writes.ts).
      got = await inferPriority(t.text, at, { kind: "capture", actor: t.writer, content: t.text }, cfg);
    } catch (e) {
      threw = e;
    } finally {
      console.error = log;
    }
    const outcome = outcomeOf(got, threw, said);
    if ("fault" in outcome) {
      failed++;
      console.error(`${t.id}: left out (${outcome.fault.slice(0, 160)})`);
      continue;
    }
    const line = runLineOf(t, outcome.got, Math.round(performance.now() - t0), model, source, `${k}/${n}`, m.key);
    appendFileSync(path, JSON.stringify(line) + "\n", { mode: 0o600 });
    if ((j + 1) % 50 === 0) console.log(`${j + 1} of ${todo.length}`);
  }
  console.log(`ran ${todo.length - failed}; ${failed} left out for a re-run`);
  if (failed) process.exitCode = 1;
}

// ── --draw ────────────────────────────────────────────────────────────────────

/** The run's lines, refused on any of checkRunLines's problems; with `source`, also when made by another draft of the inference. */
function runLines(path: string, population: readonly { id: string; text?: string }[] | null, oneAtATime = false, source?: string, version: number = INFER_PROMPT_VERSION): RunLine[] {
  const lines = readJsonl<RunLine>(path);
  const problems = [...checkRunLines(lines, population, oneAtATime, version), ...(source === undefined ? [] : sourceProblems(lines, source))];
  if (problems.length) throw new Error(problems.join("\n"));
  return lines;
}

/** A run made by another draft of the inference than `source` (this tree's): before its run is bound, SMD-4226 reads nothing from it (review pass 1). */
export function sourceProblems(lines: readonly RunLine[], source: string): string[] {
  const other = lines.find((l) => l.infer_hash !== source);
  return other ? [`the run was made by inference source ${other.infer_hash ?? "unrecorded"}, not this tree's ${source}: run it again`] : [];
}

/**
 * The run lines a measure's step reads. SMD-4226's are unsharded, of prompt v2 and its own measurement; before any
 * pilot round they must be this tree's inference, from round 1 on the run that round was drawn from, and after the pin
 * the pinned run (review pass 5).
 */
function measuredLines(m: Measure, path: string, population: readonly { id: string; text?: string }[] | null, pilotRecord: PilotFixture | null = readPilot()): RunLine[] {
  const bound = m.key === "smd-4226" && (m.registered !== null || (pilotRecord?.rounds.length ?? 0) > 0);
  const lines = runLines(outsideRepo(path, "the run file"), population, m.oneAtATime, m.key === "smd-4226" && !bound ? inferHash() : undefined,
    m.key === "smd-4226" ? MEASURED_PROMPT_VERSION_V2 : INFER_PROMPT_VERSION);
  const problems = m.key !== "smd-4226" ? [] : m.registered !== null ? pinnedRunProblems(lines, PINNED_RUN) : bound ? boundRunProblems(lines, pilotRecord!) : [];
  if (problems.length) throw new Error(problems.join("\n"));
  return lines;
}

/**
 * A run that is not the one the pilot's first round was drawn from (its runDigest): once a round is drawn the run is
 * bound, whatever the tree's inference has become since (review pass 5).
 */
export function boundRunProblems(lines: readonly RunLine[], p: PilotFixture): string[] {
  const want = p.rounds[0]?.run_digest ? fromDigits(p.rounds[0].run_digest) : null, have = runDigest(lines);
  return want === have ? [] : [`the run's digest is ${have}, not ${want ?? "unrecorded"}, the run pilot round 1 was drawn from`];
}

/** A run that is not the pinned one (PINNED_RUN): another source, model or digest, or no pinned run at all. */
export function pinnedRunProblems(lines: readonly RunLine[], pinned: { source: string; model: string; digest: string; behaviour: string } | null): string[] {
  if (pinned === null) return ["PINNED_RUN is not set: the pin names the run it reads"];
  const other = lines.find((l) => l.infer_hash !== pinned.source || l.model !== pinned.model);
  if (other) return [`the run holds lines of source ${other.infer_hash ?? "unrecorded"} and model ${other.model ?? "unrecorded"}, not the pinned run's ${pinned.source} and ${pinned.model}`];
  const have = runDigest(lines);
  return have === pinned.digest ? [] : [`the run's digest is ${have}, not the pinned run's ${pinned.digest}: another run of the same source and model`];
}

/**
 * What stands between SMD-4226's pilot and its pin, or its pinned draw: no round yet, an unsound record, a last round
 * not yet frozen, or that failed the gate or ran under other conventions than these, a registered PILOT_DIGEST
 * (`digest`) that is not the record's items, or, with `pinned`, a round drawn from another run than the pinned one.
 * Empty when the pin may be made (with `digest` the record's) or holds.
 */
export function pinProblems(p: PilotFixture | null, conventions: string, digest: string | null, pinned: { source: string; model: string; digest: string; behaviour: string } | null = null): string[] {
  if (p === null || p.rounds.length === 0) return ["no pilot round yet: --pilot, label, --pilot-freeze"];
  const problems = pilotProblems(p), last = p.rounds.at(-1)!;
  if (pinned !== null) for (const r of p.rounds) {
    if (!r.infer_source || fromDigits(r.infer_source) !== pinned.source) problems.push(`pilot round ${r.round} was drawn from a run of source ${r.infer_source ? fromDigits(r.infer_source) : "unrecorded"}, not the pinned ${pinned.source}`);
    if (!r.infer_model || fromDigits(r.infer_model) !== digest16(pinned.model)) problems.push(`pilot round ${r.round} was drawn from a run of another model than the pinned ${pinned.model}`);
    if (!r.run_digest || fromDigits(r.run_digest) !== pinned.digest) problems.push(`pilot round ${r.round} was drawn from another run than the pinned ${pinned.digest}`);
  }
  if (!frozen(last)) problems.push(`pilot round ${last.round} is drawn and not frozen: label it and --pilot-freeze`);
  else if (!last.passes) problems.push(`pilot round ${last.round} failed the gate (κ level ${last.kappa_level}, due ${last.kappa_due}): amend the conventions and pilot round ${last.round + 1}`);
  if (fromDigits(last.conventions) !== conventions) problems.push(`the conventions changed after pilot round ${last.round}: pilot round ${last.round + 1} under them`);
  if (digest !== idsDigest(pilotIds(p))) problems.push(`PILOT_DIGEST is ${digest}, the pilot's items ${idsDigest(pilotIds(p))}: set it at the pin`);
  return problems;
}

/** SMD-3670's registered section at its pin, which SMD-4226 borrows (its draw, ceiling, level words, score, verdict and bar): a refusal, or null. */
export const borrowedProblem = (current: string = registrationHash()): string | null =>
  current === REGISTERED ? null : `SMD-3670's registered section, which SMD-4226 borrows (its draw, ceiling, score, verdict and bar), is ${current}, not the pinned ${REGISTERED}`;

/** Refuse a step that reads the registration once it is not the pinned one, and SMD-4226's before its pilot allows the pin. */
function refuseUnpinned(m: Measure, step: string, pinned: { source: string; model: string; digest: string; behaviour: string } | null = PINNED_RUN, pilotRecord: PilotFixture | null = readPilot()): void {
  if (m.key === "smd-4226" && borrowedProblem()) throw new Error(borrowedProblem()!);
  if (m.registered === null) throw new Error(`${m.key}'s registration is not pinned yet: ${step} only after the pin`);
  if (m.hash() !== m.registered) throw new Error(`the registration is ${m.hash()}, not the pinned ${m.registered}: ${step} only at the pinned registration`);
  if (m.key === "smd-4226") {
    if (pinned === null) throw new Error("PINNED_RUN is not set: the pin names the run it reads");
    const problems = pinProblems(pilotRecord, conventionsDigest(), PILOT_DIGEST, pinned);
    if (problems.length) throw new Error(problems.join("\n"));
  }
}

/** The ids a measure's main draw leaves out of its run, with their successors: SMD-4226's pilot items. */
const drawExcluded = (m: Measure): Set<string> => new Set(m.key === "smd-4226" ? pilotIds(readPilot()) : []);

async function draw(runPath: string, sheetPath: string, answersPath: string, m: Measure): Promise<void> {
  const out = outsideRepo(sheetPath, "the sheet"), replies = outsideRepo(answersPath, "the reply file");
  refuseUnpinned(m, "a sheet is drawn");
  const population = await texts(m);
  const lines = measuredLines(m, runPath, population);
  const calls = lines.filter((l) => isCall(l.call)).length;
  console.log(`population ${lines.length}: ${calls} calls, ${lines.length - calls} others, by writer:`);
  for (const l of makeupLines(lines)) console.log(l);
  const { sheet, picked, short } = drawSheet(lines, population, m, drawExcluded(m));
  writeSheet(out, replies, sheet, picked, m.sheet, population, short);
}

function writeSheet(out: string, replies: string, sheet: string, picked: readonly { id: string }[], sheetFor: SheetFor, population: readonly Text[], short: string[], keepReplies = false): void {
  writeFileSync(out, sheet, { mode: 0o600 });
  if (keepReplies && existsSync(replies)) console.log(`kept ${replies} as it is`);
  else writeFileSync(replies, renderAnswers(picked.map((p) => p.id), sheetFor.title, sheetFor.stamp), { mode: 0o600 });
  console.log(`drew ${picked.length}${short.length ? ` (short: ${short.join("; ")})` : ""} → ${out}, replies → ${replies}`);
  const byId = new Map(population.map((t) => [t.id, t.text]));
  for (const l of sizeLines(picked.map((p) => byId.get(p.id)!))) console.log(l);
}

// ── --pilot, --pilot-freeze (SMD-4226) ────────────────────────────────────────

/**
 * Whether a round may be drawn: the next number, while the registration is unpinned, with no round drawn and not yet
 * frozen under these conventions, and under conventions no round failed or was abandoned under; after a pass under
 * them, the pin follows (the maintainer, 2026-11-13; review pass 4).
 */
export function nextRound(p: PilotFixture | null, round: number, conventions: string, registered: string | null): string | null {
  if (registered !== null) return "SMD-4226's registration is pinned: the pilot is over";
  const next = (p?.rounds.length ?? 0) + 1;
  if (round !== next) return `--round ${round}: the next pilot round is ${next}`;
  const last = p?.rounds.at(-1);
  if (last && !frozen(last) && fromDigits(last.conventions) === conventions) return `pilot round ${last.round} is drawn and not frozen: label it, then --pilot-freeze`;
  if (last && frozen(last) && last.passes && fromDigits(last.conventions) === conventions) return `pilot round ${last.round} passed under these conventions: pin, then --draw`;
  const barred = barredConventions(p, conventions).get(conventions);
  if (barred !== undefined) {
    const was = p!.rounds.find((r) => r.round === barred);
    return `pilot round ${barred} ${was && frozen(was) ? "failed" : "was abandoned"} under these conventions: amend them before round ${next}`;
  }
  return null;
}

/** Whether round `round` may be frozen: the last round drawn, not yet frozen, under these conventions. */
export function freezeRound(p: PilotFixture | null, round: number, conventions: string, registered: string | null): string | null {
  if (registered !== null) return "SMD-4226's registration is pinned: the pilot is over";
  const last = p?.rounds.at(-1);
  if (!last || last.round !== round) return `--round ${round}: no such round is drawn${last ? ` (the last drawn is ${last.round})` : ""}: --pilot draws it`;
  if (frozen(last)) return `pilot round ${round} is already frozen`;
  if (fromDigits(last.conventions) !== conventions) return `the conventions changed after pilot round ${round} was drawn: it is abandoned; draw round ${round + 1} under them`;
  return null;
}

/** A pilot round's draw: PILOT's sizes, by pilotSeed (the round's number). */
export const pilotDraw = (round: number): Measure["draw"] => ({ calls: PILOT.calls, others: PILOT.others, seed: pilotSeed(round) });
/** A pilot round's items over a run: pilotDraw(round) over the run less every earlier round's items and their successors. */
const pilotPicked = (lines: readonly RunLine[], round: number, earlier: ReadonlySet<string>) => drawSample(lines.filter((l) => !seenOrAfter(l, earlier)), pilotDraw(round));

/** A drawn round as recorded before anyone labels it: its items, the conventions, and its run's source, model digest and run digest. Pure. */
export function drawnRound(round: number, picked: readonly { id: string; stratum: "call" | "other" }[], conventions: string, source?: string, model?: string, run?: string): PilotRound {
  return {
    round, conventions: toDigits(conventions),
    strata: { call: picked.filter((x) => x.stratum === "call").map((x) => x.id), other: picked.filter((x) => x.stratum === "other").map((x) => x.id) },
    ...(source ? { infer_source: toDigits(source) } : {}),
    ...(model ? { infer_model: toDigits(digest16(model)) } : {}),
    ...(run ? { run_digest: toDigits(run) } : {}),
  };
}

async function pilot(runPath: string, round: number, sheetPath: string, answersPath: string): Promise<void> {
  const out = outsideRepo(sheetPath, "the sheet"), replies = outsideRepo(answersPath, "the reply file");
  const p = readPilot(), last = p?.rounds.at(-1);
  // The open round's sheet, from its recorded draw, once that record is committed: nobody sees a round's items before
  // its draw is in the history (review pass 6). The record is left as it is; a filled reply file is never overwritten.
  if (REGISTERED_V2 === null && last && !frozen(last) && last.round === round && fromDigits(last.conventions) === conventionsDigest()) {
    const refusedSheet = borrowedProblem() ?? uncommittedProblem(pilotStatus());
    if (refusedSheet) throw new Error(refusedSheet);
    const population = await texts(M4226);
    const lines = measuredLines(M4226, runPath, population, p);
    const { sheet, picked, short } = pilotSheet(lines, population, round, new Set(pilotIds({ ...p!, rounds: p!.rounds.slice(0, -1) })));
    if (!sameDraw(last, picked)) throw new Error(`the run's draw for round ${round} is not the one recorded when it was drawn`);
    writeSheet(out, replies, sheet, picked, pilotSheetFor(round), population, short, true);
    console.log(`round ${round}'s sheet printed from its committed record`);
    return;
  }
  const refused = borrowedProblem() ?? nextRound(p, round, conventionsDigest(), REGISTERED_V2) ?? uncommittedProblem(pilotStatus());
  if (refused) throw new Error(refused);
  const population = await texts(M4226);
  const lines = measuredLines(M4226, runPath, population, p);
  const calls = lines.filter((l) => isCall(l.call)).length;
  console.log(`population ${lines.length}: ${calls} calls, ${lines.length - calls} others, by writer:`);
  for (const l of makeupLines(lines)) console.log(l);
  const { picked } = pilotSheet(lines, population, round, new Set(pilotIds(p)));
  const next: PilotFixture = {
    generated: new Date().toISOString(), note: p?.note ?? "SMD-4226 PR 2's pilot rounds, each recorded when drawn and again when frozen.",
    rounds: [...(p?.rounds ?? []), drawnRound(round, picked, conventionsDigest(), lines[0]?.infer_hash, lines[0]?.model, runDigest(lines))],
  };
  writeFileSync(PILOT_FIXTURE, JSON.stringify(next, null, 2) + "\n");
  console.log(`recorded round ${round} as drawn in ${relative(REPO, PILOT_FIXTURE)} (${picked.length} items): commit it, then run this command again for the sheet`);
}

/** Whether any commit reachable from HEAD ever held a file at `path`. */
function everCommitted(path: string): boolean {
  const r = Bun.spawnSync(["git", "log", "--format=%H", "-1", "--", path], { cwd: REPO });
  if (r.exitCode !== 0) throw new Error(`git log of ${relative(REPO, path)} failed: ${r.stderr.toString().trim()}`);
  return r.stdout.toString().trim() !== "";
}

/** `git status --porcelain` of the pilot record: what the working tree holds that its last commit doesn't. */
function pilotStatus(): string {
  const r = Bun.spawnSync(["git", "status", "--porcelain", "--untracked-files=all", "--", PILOT_FIXTURE], { cwd: REPO });
  if (r.exitCode !== 0) throw new Error(`git status of the pilot record failed: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}

/**
 * A pilot record the working tree changed since its last commit: each round is committed when drawn, before its sheet
 * is printed, and again when frozen, before the next step (review passes 3, 4 and 6). Null when clean.
 */
export const uncommittedProblem = (porcelain: string): string | null =>
  porcelain.trim() === "" ? null : "the pilot record holds a change not yet committed: commit fixtures/inferred-priority-v2-pilot.json first";

/** A pilot round's sheet: v2's conventions, stamped with their digest. */
export const pilotSheetFor = (round: number): SheetFor => ({ title: `SMD-4226 PR 2 pilot, round ${round}`, conventions: CONVENTIONS_V2, stamp: conventionsStamp() });

/** A pilot round recorded: its labels, both κ and the gate, under the conventions' digest `conventions`. Pure. */
export function pilotRound(
  round: number, picked: readonly { id: string; stratum: "call" | "other" }[], gold: ReadonlyMap<string, Label>, second: ReadonlyMap<string, Label>, conventions: string,
  source?: string, model?: string, run?: string,
): PilotRound {
  const g = pilotGate(picked.map((x) => gold.get(x.id)!), picked.map((x) => second.get(x.id)!));
  return {
    ...drawnRound(round, picked, conventions, source, model, run),
    items: Object.fromEntries(picked.map((x) => [x.id, { gold: gold.get(x.id)!, second: second.get(x.id)! }])),
    kappa_level: g.level, kappa_due: g.due, passes: g.passes,
  };
}

/** A recorded round's report: both κ against the gate, and each item the raters split on, by number and id (labels only, no text). */
export function pilotLines(r: PilotRound, order: readonly string[]): string[] {
  const k = (x: number | null | undefined) => (x === null || x === undefined ? "— (one category, full agreement)" : x.toFixed(3));
  const words = (l: Label) => `${l.levels.length ? l.levels.map((v) => Object.keys(LEVEL_WORDS)[v]).join(",") : "-"} | ${l.dues.length ? l.dues.map((d) => `+${d}`).join(",") : "-"}`;
  const split = order.flatMap((id, i) => {
    const it = r.items?.[id];
    return it && JSON.stringify(it.gold) !== JSON.stringify(it.second)
      ? [`  item ${String(i + 1).padStart(3, "0")} (${id.slice(0, 8)}): gold ${words(it.gold)}; second ${words(it.second)}`]
      : [];
  });
  return [
    `pilot round ${r.round}: κ level ${k(r.kappa_level)}, κ whether a due day is stated ${k(r.kappa_due)}; the gate is ${PILOT.kappaMin} on each`,
    r.passes ? "the gate holds: pin the registration (set PILOT_DIGEST and PINNED_RUN, then REGISTERED_V2), then --draw" : `the gate fails: amend the conventions, then pilot round ${r.round + 1}`,
    ...(split.length ? ["where the raters split (due days counted from each item's capture day):", ...split] : ["the raters agree on every item"]),
  ];
}

/**
 * What is wrong with the two filled files of a pilot round: one file named for both raters, or a file that names no
 * conventions' digest, several, or another than these (`conventions`): a round is recorded under the conventions its
 * raters read, never ones amended while they labelled (review pass 1). Identical contents are only warned of: two
 * raters may agree throughout.
 */
export function raterProblems(gold: { path: string; text: string }, second: { path: string; text: string }, conventions: string): { problems: string[]; warnings: string[] } {
  const problems: string[] = [], warnings: string[] = [];
  if (resolve(gold.path) === resolve(second.path)) problems.push(`${gold.path} is named for both raters`);
  for (const f of [gold, second]) {
    const named = conventionsIn(f.text);
    if (named !== conventions) problems.push(`${f.path} names conventions ${named ?? "none (or several)"}, not these (${conventions}): its raters read other conventions; draw the round again`);
  }
  if (gold.text === second.text) warnings.push("the two files are identical: two raters, or one file copied?");
  return { problems, warnings };
}

/** Refuse two raters' files that raterProblems finds wrong, warning of what it only warns of. */
function checkRaterFiles(goldPath: string, secondPath: string, conventions: string): void {
  const files = [goldPath, secondPath].map((path) => ({ path, text: readFileSync(outsideRepo(path, "a filled sheet or reply file"), "utf8") }));
  const { problems, warnings } = raterProblems(files[0], files[1], conventions);
  if (problems.length) throw new Error(problems.join("\n"));
  for (const w of warnings) console.error(`warning: ${w}`);
}

/** Whether the run's draw for a round is the one its record says was drawn: the same items in the same strata. Pure. */
export const sameDraw = (recorded: PilotRound, picked: readonly { id: string; stratum: "call" | "other" }[]): boolean =>
  JSON.stringify(recorded.strata) === JSON.stringify(drawnRound(recorded.round, picked, fromDigits(recorded.conventions)).strata);

function pilotFreeze(runPath: string, round: number, goldPath: string, secondPath: string, note: string): void {
  const p = readPilot(), conventions = conventionsDigest();
  const refused = borrowedProblem() ?? freezeRound(p, round, conventions, REGISTERED_V2) ?? uncommittedProblem(pilotStatus());
  if (refused) throw new Error(refused);
  checkRaterFiles(goldPath, secondPath, conventions);
  const lines = measuredLines(M4226, runPath, null);
  const drawn = p!.rounds.at(-1)!;
  const { picked } = pilotPicked(lines, round, new Set(pilotIds({ ...p!, rounds: p!.rounds.slice(0, -1) })));
  if (!sameDraw(drawn, picked)) throw new Error(`the run's draw for round ${round} is not the one recorded when it was drawn: the run file changed since`);
  const sheets = labelsOf(lines, picked, goldPath, secondPath);
  const r = pilotRound(round, picked, sheets[0], sheets[1], conventions, lines[0]?.infer_hash, lines[0]?.model, runDigest(lines));
  const next: PilotFixture = { generated: new Date().toISOString(), note: `${p!.note}\nround ${round}: ${note}`, rounds: [...p!.rounds.slice(0, -1), r] };
  writeFileSync(PILOT_FIXTURE, JSON.stringify(next, null, 2) + "\n");
  console.log(`froze pilot round ${round} → ${relative(REPO, PILOT_FIXTURE)}: commit it before the next step`);
  for (const l of pilotLines(r, picked.map((x) => x.id))) console.log(l);
}

/** Two raters' filled sheets or reply files, tied to a draw over the run. */
function labelsOf(lines: readonly RunLine[], picked: readonly { id: string }[], goldPath: string, secondPath: string): Map<string, Label>[] {
  const byId = new Map(lines.map((l) => [l.id, l]));
  const pickedAt = picked.map((p) => ({ id: p.id, at: byId.get(p.id)!.at }));
  return [goldPath, secondPath].map((p) => {
    const { labels, problems } = filledLabels(readFileSync(outsideRepo(p, "a filled sheet or reply file"), "utf8"), pickedAt);
    if (problems.length) throw new Error(`${p}:\n  ${problems.join("\n  ")}`);
    return labels;
  });
}

// ── --pin-values (SMD-4226) ───────────────────────────────────────────────────

/**
 * The pin's values from the pilot record and the run: PILOT_DIGEST, PINNED_RUN (with `behaviour`, the behaviourDigest
 * of the source the run was made with), and the REGISTERED_V2 the rules file hashes to once both are set in
 * `rulesText`, with what would still refuse the pin. Pure (review pass 4).
 */
export function pinValues(rulesText: string, p: PilotFixture | null, lines: readonly RunLine[], conventions: string, behaviour: string | null): {
  pilotDigest: string; pinned: { source: string; model: string; digest: string; behaviour: string } | null; registered: string | null; problems: string[];
} {
  const pilotDigest = idsDigest(pilotIds(p)), first = lines[0];
  const pinned = first?.infer_hash && first.model && behaviour ? { source: first.infer_hash, model: first.model, digest: runDigest(lines), behaviour } : null;
  const problems = [
    ...(first?.infer_hash && first.model ? [] : ["the run's first line records no source or model"]),
    ...(behaviour ? [] : ["the run's source was not found in this branch's history, so its behaviour is unknown"]),
    ...pinProblems(p, conventions, pilotDigest, pinned),
  ];
  const from = "export const PILOT_DIGEST: string | null = null;", fromRun = "export const PINNED_RUN: { source: string; model: string; digest: string; behaviour: string } | null = null;";
  if (!rulesText.includes(from) || !rulesText.includes(fromRun)) problems.push("inferred-priority-v2.ts no longer holds the unpinned PILOT_DIGEST and PINNED_RUN lines");
  const registered = problems.length || !pinned ? null : registrationHashV2(rulesText
    .replace(from, pilotDigestLine(pilotDigest))
    .replace(fromRun, pinnedRunLine(pinned)));
  return { pilotDigest, pinned, registered, problems };
}

/** The PINNED_RUN line the pin sets, exactly as --pin-values prints it and pinValues hashes it. */
export const pinnedRunLine = (pinned: { source: string; model: string; digest: string; behaviour: string }): string =>
  `export const PINNED_RUN: { source: string; model: string; digest: string; behaviour: string } | null = { source: ${JSON.stringify(pinned.source)}, model: ${JSON.stringify(pinned.model)}, digest: ${JSON.stringify(pinned.digest)}, behaviour: ${JSON.stringify(pinned.behaviour)} };`;

/** This tree's inference's behaviour (behaviourDigest over priority-infer.ts as it stands). */
export const treeBehaviour = (): string => behaviourDigest(inferModule);

/**
 * The behaviour of the inference a run was made with: the commit in HEAD's history whose priority-infer.ts is that
 * source, its server-portable and db archived to a scratch directory outside the repo and fingerprinted there. Null
 * when no commit holds the source.
 */
export async function behaviourAtSource(source: string): Promise<string | null> {
  const git = (...a: string[]) => {
    const r = Bun.spawnSync(["git", ...a], { cwd: REPO });
    if (r.exitCode !== 0) throw new Error(`git ${a[0]} failed: ${r.stderr.toString().trim()}`);
    return r.stdout.toString();
  };
  if (source === inferHash()) return treeBehaviour();
  const commit = git("log", "--format=%H", "--", "server-portable/priority-infer.ts").trim().split("\n").find((c) =>
    createHash("sha256").update(git("show", `${c}:server-portable/priority-infer.ts`).replace(/\r\n/g, "\n")).digest("hex").slice(0, 12) === source);
  if (!commit) return null;
  const dir = mkdtempSync(join(tmpdir(), "smd-4226-source-"));
  try {
    const archive = Bun.spawnSync(["git", "archive", commit, "server-portable", "db"], { cwd: REPO });
    if (archive.exitCode !== 0) throw new Error(`git archive failed: ${archive.stderr.toString().trim()}`);
    const tar = Bun.spawnSync(["tar", "-x", "-C", dir], { stdin: archive.stdout });
    if (tar.exitCode !== 0) throw new Error(`tar failed: ${tar.stderr.toString().trim()}`);
    for (const d of ["server-portable", "db"]) symlinkSync(join(REPO, d, "node_modules"), join(dir, d, "node_modules"));
    return behaviourDigest(await import(join(dir, "server-portable", "priority-infer.ts")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The PILOT_DIGEST line the pin sets, exactly as --pin-values prints it and pinValues hashes it. */
const pilotDigestLine = (digest: string): string => `export const PILOT_DIGEST: string | null = ${JSON.stringify(digest)};`;

// ── --freeze ──────────────────────────────────────────────────────────────────

function freeze(runPath: string, goldPath: string, secondPath: string, note: string, m: Measure): void {
  refuseUnpinned(m, "labels are frozen");
  if (m.key === "smd-4226" && (existsSync(m.fixture) || everCommitted(m.fixture)))
    throw new Error(`${relative(REPO, m.fixture)} is already frozen, or was once committed: a measurement is frozen once (review passes 3, 6)`);
  // SMD-4226's main sheet is held as its pilot is: two files, each naming the registered conventions (review pass 2).
  if (m.key === "smd-4226") checkRaterFiles(goldPath, secondPath, conventionsDigest());
  const lines = measuredLines(m, runPath, null);
  const excluded = drawExcluded(m), frame = lines.filter((l) => !seenOrAfter(l, excluded));
  const { picked } = drawSample(frame, m.draw);
  const byId = new Map(lines.map((l) => [l.id, l]));
  const sheets = labelsOf(lines, picked, goldPath, secondPath);
  const items: Item[] = picked.map((p) => {
    const l = byId.get(p.id)!;
    return { id: p.id, stratum: p.stratum, writer: l.writer, call: l.call, gold: sheets[0].get(p.id)!, second: sheets[1].get(p.id)! };
  });
  // The population is the frame the draw was taken from (SMD-4226's less its pilot items), so a short stratum
  // reads as such.
  const calls = frame.filter((l) => isCall(l.call)).length;
  const fixture = toFixture(items, {
    generated: new Date().toISOString(), note: m.key === "smd-4226" ? `${note} (run by ${lines[0]?.model ?? "an unrecorded model"})` : note,
    promptVersion: lines[0]?.prompt_version ?? INFER_PROMPT_VERSION, population: { calls, others: frame.length - calls }, registration: m.registered!,
    ...(m.key === "smd-4226" ? { inferSource: lines[0]?.infer_hash } : {}),
  });
  writeFileSync(m.fixture, JSON.stringify(fixture, null, 2) + "\n");
  console.log(`froze ${items.length} items → ${relative(REPO, m.fixture)}`);
}

// ── The report ────────────────────────────────────────────────────────────────

const pct = (s: Share) => (s.share === null ? `— (0)` : `${s.share.toFixed(3)} (${s.hit} of ${s.n})`);

/**
 * The report's lines for a measure's fixture, at its rules file's registration (`current`, its hash by default): pure,
 * so the self-check reads them. SMD-4226's adds the due precision on labels listing at most DUE_LIST_BOUND days.
 */
export function reportLines(
  f: Fixture, current?: string, m: Measure = M3670, behaviour: string = treeBehaviour(), borrowed: string = registrationHash(), pinnedRun: { source: string; model: string; digest: string; behaviour: string } | null = PINNED_RUN,
): string[] {
  const cur = current ?? m.hash();
  const { items, problems } = fromFixture(f);
  if (problems.length) return ["the fixture is not sound:", ...problems.map((p) => `  ${p}`)];
  const s: Score = score(items), v = verdict(s);
  const rated = items.filter((i) => i.second !== null);
  const k = (cat: (l: Label) => string) => (rated.length ? kappa(rated.map((i) => cat(i.gold)), rated.map((i) => cat(i.second!))) : null);
  const kl = k(levelCategory), kd = k(dueCategory);
  // κ on due reads only whether a day is stated; of the items where both raters state days, how many state the same ones.
  const bothDue = rated.filter((i) => i.gold.dues.length > 0 && i.second!.dues.length > 0);
  const sameDays = bothDue.filter((i) => JSON.stringify(i.gold.dues) === JSON.stringify(i.second!.dues)).length;
  const registered = f.registration.map((d) => d.toString(16)).join("");
  const pinned = m.registered !== null && registered === m.registered && cur === m.registered && (m.key !== "smd-4226" || borrowed === REGISTERED);
  const measuredSource = f.infer_source ? fromDigits(f.infer_source) : null;
  // SMD-4226's verdict gates while the fixture is the pinned run's and the tree's inference behaves as that run's did:
  // a change that moves no request and no reading on the registered probes leaves it (the maintainer, 2026-12-23).
  const sameSource = m.key !== "smd-4226" || (pinnedRun !== null && measuredSource === pinnedRun.source && behaviour === pinnedRun.behaviour);
  const shipped = f.prompt_version === INFER_PROMPT_VERSION && sameSource;
  const outcome = v.passes ? "PASSES" : `FAILS — ${v.failures.join("; ")}`;
  const dueCalls = items.filter((i) => i.stratum === "call" && i.call.due !== null);
  const bounded = { n: dueCalls.length, hit: dueCalls.filter((i) => dueReadBounded(i.call, i.gold)).length };
  const boundedLine = `  matching a label of at most ${DUE_LIST_BOUND} days  ${pct({ ...bounded, share: bounded.n === 0 ? null : bounded.hit / bounded.n })}   (no bar; a match on a longer list counts as none)`;
  return [
    `population ${f.population.calls + f.population.others}: ${f.population.calls} calls, ${f.population.others} others (prompt v${f.prompt_version}); sample ${items.length}`,
    `level precision  ${pct(s.level)}   bar ≥ ${BAR.levelPrecisionMin}`,
    `due precision    ${pct(s.due)}   bar ≥ ${BAR.duePrecisionMin}`,
    ...(m.key === "smd-4226" ? [boundedLine] : []),
    `High on none     ${pct(s.highOnNone)}   bar < ${BAR.highOnNoneMax}`,
    ...Object.entries(s.writers).map(([w, x]) => `  ${w}: level ${pct(x.level)}, due ${pct(x.due)}`),
    `missed, of the others: level ${pct(s.missed.level)}, due ${pct(s.missed.due)} (no bar)`,
    `κ between the raters: level ${kl === null ? "—" : kl.toFixed(3)}, whether a due day is stated ${kd === null ? "—" : kd.toFixed(3)} (${rated.length} items); the same days on ${sameDays} of the ${bothDue.length} both date`,
    !pinned
      ? m.key === "smd-4226" && borrowed !== REGISTERED
        ? `no verdict: SMD-3670's registered section (its score, verdict and bar, which this measurement borrows) is ${borrowed}, not the pinned ${REGISTERED}`
        : `no verdict: the fixture was labelled under registration ${registered}; this file's is ${cur}, the pinned one ${m.registered ?? "not yet made"}`
      : shipped
        ? `verdict: ${v.passes ? "PASSES — count_inferred may be turned on" : outcome}`
        : !sameSource
          ? measuredSource !== (pinnedRun?.source ?? null)
            ? `verdict on inference source ${measuredSource ?? "unrecorded"}, not the pinned run's ${pinnedRun?.source ?? "unset"}, so it gates nothing: ${outcome}`
            : `verdict on an inference that behaved as ${pinnedRun!.behaviour}; this tree's behaves as ${behaviour}, so it gates nothing: ${outcome}`
          : `verdict on prompt v${f.prompt_version}, not the shipped v${INFER_PROMPT_VERSION}, so it gates nothing: ${outcome}`,
  ];
}

// ── --dev: a new prompt against the frozen labels ─────────────────────────────

/**
 * A development check (SMD-4226): a run of the shipped prompt over the fixture's texts, scored against the frozen
 * labels. It is no verdict: the fixture's items were drawn from v1's calls, so the 120 are no random sample for any
 * other prompt, and a prompt tuned on them can fit them. A verdict needs a new registration and a fresh draw.
 * Prints each half's precision over the run's calls among the 120, High where the gold reads no level, how many of the
 * gold's levels and days the run reads, and each call where the gold reads nothing, by writer, id and phrase (the run
 * file's own, so this prints private text: run it in a terminal, never in CI).
 */
export function devLines(f: Fixture, lines: readonly RunLine[], current: string = inferHash()): string[] {
  const { items, problems } = fromFixture(f);
  if (problems.length) return ["the fixture is not sound:", ...problems.map((p) => `  ${p}`)];
  const runOf = new Map(lines.map((l) => [l.id, l]));
  const missing = items.filter((i) => !runOf.has(i.id));
  if (missing.length) return [`the run lacks ${missing.length} of the fixture's ${items.length} items: run it with --only-fixture first`];
  const now = items.map((i) => ({ ...i, stratum: "call" as const, call: runOf.get(i.id)!.call }));
  const s = score(now);
  const goldLevels = now.filter((i) => i.gold.levels.length > 0), goldDues = now.filter((i) => i.gold.dues.length > 0);
  let strayItems = 0, strayLevels = 0, strayDues = 0;
  const strays = now.flatMap((i) => {
    const l = runOf.get(i.id)!, out: string[] = [];
    if (i.call.level !== null && i.gold.levels.length === 0) out.push(`  level ${i.call.level} on ${i.writer} ${i.id.slice(0, 8)}: "${(l.level_phrase ?? "").slice(0, 80)}"`);
    if (i.call.due !== null && i.gold.dues.length === 0) out.push(`  due +${i.call.due} on ${i.writer} ${i.id.slice(0, 8)}: "${(l.due_phrase ?? "").slice(0, 80)}"`);
    if (i.call.level !== null && i.gold.levels.length === 0) strayLevels++;
    if (i.call.due !== null && i.gold.dues.length === 0) strayDues++;
    if (out.length) strayItems++;
    return out;
  });
  return [
    `development check, prompt v${lines[0]?.prompt_version} over the ${items.length} frozen items (no verdict: they were drawn from v${f.prompt_version}'s calls)`,
    `the run's inference source ${lines[0]?.infer_hash ?? "unrecorded"}${lines[0]?.infer_hash === current ? ", the current one" : `, not the current ${current}: re-run it to score this tree`}`,
    `level reads the gold agrees with  ${pct(s.level)}`,
    `due reads the gold agrees with    ${pct(s.due)}`,
    `High where the gold reads none    ${pct(s.highOnNone)}`,
    `the gold's levels read            ${goldLevels.filter((i) => levelRead(i.call, i.gold)).length} of ${goldLevels.length}`,
    `the gold's due days read          ${goldDues.filter((i) => dueRead(i.call, i.gold)).length} of ${goldDues.length}`,
    `items where the run reads a half the gold doesn't: ${strayItems} (a level on ${strayLevels}, a due day on ${strayDues})`,
    ...strays,
  ];
}

// ── --self-check ──────────────────────────────────────────────────────────────

function selfCheck(): void {
  const { assert, report } = createAssert();
  const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  // The registration.
  assert(registrationHash() === REGISTERED, `the registered section is the pinned one (${registrationHash()} = ${REGISTERED}); a change is a new registration, made before any sheet is drawn`);
  assert(BAR.levelPrecisionMin === 0.8 && BAR.duePrecisionMin === 0.9 && BAR.highOnNoneMax === 0.05 && MIN_CALLS === 10,
    "the bar is the one the maintainer chose on 2026-11-10 (0.80, 0.90, under 0.05, on at least 10 calls): changing it is a decision recorded on SMD-3670");
  assert(DRAW.calls === 60 && DRAW.others === 60, "the draw is the maintainer's 60 calls and 60 others");
  assert(CEILING === INFERRED_CEILING, "the ceiling is priority-infer.ts's INFERRED_CEILING, so the measurement reads a call as the live capture states it");
  assert(CONVENTIONS.some((c) => /citation, not a stated level/.test(c)), "the conventions carry the maintainer's call on a quoted ticket label");
  const src = readFileSync(join(HERE, "inferred-priority.ts"), "utf8");
  assert(registrationHash(src.replace("levelPrecisionMin: 0.8", "levelPrecisionMin: 0.7")) !== registrationHash(src), "a moved bar moves the registration");
  assert(registrationHash(src.replace("function kappa", "function kappa ")) === registrationHash(src), "the κ, the sheet and the fixture are outside the registration");
  assert(registrationHash(src.replace(/\n/g, "\r\n")) === registrationHash(src), "a CRLF checkout hashes the same");
  let threw = false;
  try { registeredSection("no markers"); } catch { threw = true; }
  assert(threw, "a file without the section's markers is refused, not hashed empty");
  assert(registrationDigits("0af").join() === "0,10,15", "the fixture records the hash as its hex digits");

  // Days.
  const tue = new Date("2026-11-03T23:30:00Z");
  assert(dayOffset(tue, "2026-11-06") === 3, "Friday is 3 days after a Tuesday capture");
  assert(dayOffset(tue, "2026-11-03") === 0 && dayOffset(tue, "2026-11-02") === -1, "the capture day is 0, the day before -1");
  assert(dayOffset(new Date("2026-03-07T12:00:00Z"), "2026-03-09") === 2, "a day count does not move across a DST change");
  assert(dayOffset(tue, "2026-02-30") === null && dayOffset(tue, "11/06") === null, "a day that does not exist, or another format, is refused");

  // A call from what inferPriority returned.
  const inf = (level: number | null, day: string | null, by: "rule" | "model" = "rule"): Inferred => ({
    level: level === null ? null : { value: level as 0, word: "w", phrase: "p" }, due: day === null ? null : { day, phrase: "p", by },
  });
  assert(JSON.stringify(callOf(inf(3, "2026-11-06"), tue)) === JSON.stringify({ level: 3, due: 3, byRule: true }), "a High due Friday is level 3, due 3, by the rules");
  assert(callOf(inf(5, null), tue).level === 3, "a level past the ceiling is measured at it");
  assert(JSON.stringify(callOf(null, tue)) === JSON.stringify({ level: null, due: null, byRule: null }) && !isCall(callOf(null, tue)), "nothing read is no call");
  assert(callOf(inf(null, "2026-11-04", "model"), tue).byRule === false && isCall(callOf(inf(null, "2026-11-04"), tue)), "a due day alone is a call, and says it was the model's");
  assert(callOf(inf(0, null), tue).level === 0 && isCall(callOf(inf(0, null), tue)), "a level of none is a level call");

  // The draw.
  const rows = Array.from({ length: 300 }, (_, i) => ({ id: id(i), call: i % 5 === 0 ? { level: 2, due: null, byRule: null } : { level: null, due: null, byRule: null } }));
  const d1 = drawSample(rows), d2 = drawSample([...rows].reverse());
  assert(d1.picked.length === 120 && d1.short.length === 0, "the draw takes 60 calls and 60 others");
  assert(d1.picked.filter((p) => p.stratum === "call").length === 60, "60 of the draw are calls");
  assert(JSON.stringify(d1.picked) === JSON.stringify(d2.picked), "the draw does not depend on the rows' order");
  assert(d1.picked.every((p) => (p.stratum === "call") === isCall(rows.find((r) => r.id === p.id)!.call)), "every drawn item is in its own stratum");
  assert(new Set(d1.picked.map((p) => p.id)).size === 120, "no item is drawn twice");
  const firstHalf = d1.picked.slice(0, 60).filter((p) => p.stratum === "call").length;
  assert(firstHalf > 15 && firstHalf < 45, `the sheet mixes the strata (${firstHalf} calls in its first half)`);
  assert(JSON.stringify(drawSample(rows, { ...DRAW, seed: "other" }).picked) !== JSON.stringify(d1.picked), "the seed decides the draw");
  const few = drawSample(rows.slice(0, 50));
  assert(few.picked.filter((p) => p.stratum === "call").length === 10 && few.short.join() === "calls: 10 of 60,others: 40 of 60", "a short stratum is taken whole, and said");

  // Reading a call against a label.
  const L = (levels: number[], dues: number[] = []): Label => ({ levels, dues });
  const C = (level: number | null, due: number | null = null): Call => ({ level, due, byRule: null });
  assert(levelRead(C(3), L([4])) && levelRead(C(3), L([5])), "a label of urgent or critical matches a High call (the ceiling)");
  assert(!levelRead(C(2), L([3])) && !levelRead(C(2), L([])), "a different level, or none read, is not read");
  assert(levelRead(C(1), L([3, 1])), "a call matching any of the levels listed is read");
  assert(!levelRead(C(null), L([2])), "a call with no level reads no level");
  assert(levelRead(C(0), L([0])) && !levelRead(C(0), L([])), "none is a level, distinct from none stated");
  assert(dueRead(C(null, 3), L([], [3])) && dueRead(C(null, 5), L([], [3, 5])) && !dueRead(C(null, 4), L([], [3])) && !dueRead(C(null, null), L([], [3])), "a due day is read when it is one listed");

  // The score and the verdict, at their edges.
  const items = (spec: { level?: [number, number]; due?: [number, number]; high?: number; others?: [number, number] }): Item[] => {
    const out: Item[] = [];
    let n = 0;
    const push = (stratum: "call" | "other", call: Call, gold: Label, writer = "session-hook") => out.push({ id: id(n++), stratum, writer, call, gold, second: gold });
    const [lh, ln] = spec.level ?? [0, 0];
    for (let i = 0; i < ln; i++) push("call", C(2), i < lh ? L([2]) : L([1]));
    for (let i = 0; i < (spec.high ?? 0); i++) push("call", C(3), L([]));
    const [dh, dn] = spec.due ?? [0, 0];
    for (let i = 0; i < dn; i++) push("call", C(null, 1), i < dh ? L([], [1]) : L([], [2]));
    const [om, on] = spec.others ?? [0, 0];
    for (let i = 0; i < on; i++) push("other", C(null), i < om ? L([3], [2]) : L([]), "claude-code");
    return out;
  };
  const sPass = score(items({ level: [16, 20], due: [9, 10], others: [3, 30] }));
  assert(sPass.level.share === 0.8 && sPass.due.share === 0.9, "16 of 20 levels and 9 of 10 days score 0.8 and 0.9");
  assert(verdict(sPass).passes, "exactly at the bar passes");
  assert(sPass.missed.level.share === 0.1 && sPass.missed.due.share === 0.1, "the misses are the others' share the gold reads something in");
  assert(sPass.writers["session-hook"]?.level.n === 20 && sPass.writers["claude-code"] === undefined, "per writer counts the calls only");
  const sLevel = score(items({ level: [15, 20], due: [9, 10] }));
  assert(!verdict(sLevel).passes && verdict(sLevel).failures.length === 1 && /level precision/.test(verdict(sLevel).failures[0]), "0.75 of levels fails on level precision alone");
  const sDue = score(items({ level: [16, 20], due: [17, 20] }));
  assert(verdict(sDue).failures.length === 1 && /due precision/.test(verdict(sDue).failures[0]), "0.85 of days fails on due precision alone");
  const sFew = score(items({ level: [9, 9], due: [10, 10] }));
  assert(verdict(sFew).failures.length === 1 && /measured on 9 calls/.test(verdict(sFew).failures[0]), "a half measured on 9 calls fails as unmeasured, however precise");
  const sHigh = score(items({ level: [57, 57], high: 3, due: [10, 10] }));
  assert(sHigh.highOnNone.share === 0.05 && verdict(sHigh).failures.some((f) => /High where no level/.test(f)), "High on none at 3 of 60 (0.05) fails: the bar is under 0.05");
  const sHighOk = score(items({ level: [77, 77], high: 3, due: [10, 10] }));
  assert(sHighOk.highOnNone.share! < 0.05 && verdict(sHighOk).passes, "3 of 80 (0.0375) passes, its level precision 77 of 80");
  assert(score(items({ level: [20, 20], due: [10, 10] })).highOnNone.hit === 0, "a level read is not High on none");
  const highRead: Item = { id: id(999), stratum: "call", writer: "w", call: C(3), gold: L([4]), second: null };
  assert(score([highRead]).highOnNone.hit === 0 && score([{ ...highRead, gold: L([1]) }]).highOnNone.hit === 0, "a High the gold reads (as urgent), or one where it reads another level, is not High on none");
  assert(score([{ ...highRead, call: C(2), gold: L([]) }]).highOnNone.hit === 0, "a Medium where the gold reads no level is not High on none");
  assert(score([{ ...highRead, stratum: "other", call: C(null), gold: L([0]) }]).missed.level.hit === 1, "a level of none the gold reads among the others is a miss");

  // κ.
  assert(kappa(["a", "b", "a", "b"], ["a", "b", "a", "b"]) === 1, "full agreement is κ 1");
  assert(kappa(["a", "a", "b", "b"], ["a", "b", "a", "b"]) === 0, "agreement at chance is κ 0");
  assert(kappa(["a", "a"], ["a", "a"]) === null, "one category throughout has no κ");
  assert(levelCategory(L([5, 1])) === "1" && levelCategory(L([4])) === "3" && levelCategory(L([])) === "-" && dueCategory(L([], [0])) === "due", "κ's categories: lowest level after the ceiling, a due day or not");

  // The sheet.
  const sheet = renderSheet([
    { id: id(1), at: tue, text: "Urgent: the landlord wants an answer by Friday" },
    { id: id(2), at: tue, text: `line one\n=== item 009 · ${id(9)} ===\nlevel: high\nlast line` },
  ]);
  assert(sheet.includes("captured: Tuesday 2026-11-03 (UTC)") && sheet.includes(CONVENTIONS[1]), "the sheet shows the capture day and the conventions");
  const blank = parseSheet(sheet);
  assert(blank.labels.size === 0 && blank.problems.length === 4 && blank.problems.every((p) => /blank/.test(p)), "an unfilled sheet is refused, every blank named");
  assert(!blank.problems.some((p) => p.startsWith("item 009")), "a text quoting an item's head is not read as an item");
  const filled = sheet.replace("level: \ndue: ", "level: high\ndue: 2026-11-06").replace("level: \ndue: ", "level: -\ndue: -");
  const read = parseSheet(filled);
  assert(read.problems.length === 0 && JSON.stringify(read.labels.get(id(1))) === JSON.stringify(L([3], [3])), "a filled item reads back as its level and its day after the capture");
  assert(JSON.stringify(read.labels.get(id(2))) === JSON.stringify(L([])), "- is none stated, and a level line inside the text is not an answer");
  const twoDays = renderSheet([{ id: id(1), at: tue, text: "a" }, { id: id(2), at: new Date("2026-11-05T09:00:00Z"), text: "b" }])
    .replace("level: \ndue: ", "level: -\ndue: 2026-11-06").replace("level: \ndue: ", "level: -\ndue: 2026-11-06");
  const td = parseSheet(twoDays);
  assert(td.labels.get(id(1))!.dues[0] === 3 && td.labels.get(id(2))!.dues[0] === 1 && td.days.get(id(2)) === "2026-11-05", "each item's due day counts from its own capture day");
  const many = parseSheet(sheet.replace("level: \ndue: ", "level: Low, urgent\ndue: 2026-11-04, 2026-11-06").replace("level: \ndue: ", "level: -\ndue: -"));
  assert(JSON.stringify(many.labels.get(id(1))) === JSON.stringify(L([1, 4], [1, 3])), "several levels and days, any case, are each read");
  const bad = parseSheet(sheet.replace("level: \ndue: ", "level: hihg\ndue: Friday").replace("level: \ndue: ", "level: -\ndue: -"));
  assert(bad.problems.length === 2 && /level "hihg"/.test(bad.problems[0]) && /due "Friday"/.test(bad.problems[1]), "a misspelt level and a day that is not a date are refused");
  assert(parseSheet(filled + "\n" + filled.split("\n").slice(-12).join("\n")).problems.some((p) => /twice/.test(p)), "an item listed twice is refused");
  const noMark = parseSheet(filled.replace("level: high\ndue: 2026-11-06\n--- text ---\n", "level: high\ndue: 2026-11-06\n"));
  assert(noMark.problems.some((p) => /item 001 .*no "--- text ---" line/.test(p)) && !noMark.labels.has(id(1)), "an item that lost its text marker is refused, not read on into its text");
  const twiceField = parseSheet(filled.replace("level: high\ndue: 2026-11-06", "level: high\nlevel: low\ndue: 2026-11-06"));
  assert(twiceField.problems.some((p) => /item 001 .*level given twice/.test(p)), "a field given twice is refused");
  assert(Object.keys(LEVEL_WORDS).join() === "none,low,medium,high,urgent,critical", "the sheet's level words are the scale's six");

  // The fixture.
  const its = items({ level: [16, 20], due: [9, 10], others: [3, 30] });
  const fx = toFixture(its, { generated: "2026-11-10T00:00:00Z", note: "planted", promptVersion: INFER_PROMPT_VERSION, population: { calls: 300, others: 1000 } });
  const strings: string[] = [];
  const walk = (n: unknown, key: string): void => {
    if (typeof n === "string") { if (!["note", "generated"].includes(key) && !/^[0-9a-f-]{36}$/.test(n)) strings.push(`${key}=${n}`); }
    else if (Array.isArray(n)) n.forEach((v) => walk(v, key));
    else if (n && typeof n === "object") for (const [k, v] of Object.entries(n)) { if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !/^[0-9a-f-]{36}$/.test(k)) strings.push(`key ${k}`); walk(v, k); }
  };
  walk(fx, "$");
  assert(strings.length === 0, `the fixture holds ids, numbers, note and generated alone, as check 9 requires (${strings.join(", ")})`);
  assert(writerKey("session-hook") === "session_hook" && writerKey("7up") === "w_7up" && writerKey("") === "unknown", "a writer's name becomes a key check 9 takes");
  const back = fromFixture(fx);
  assert(back.problems.length === 0 && JSON.stringify(score(back.items.map((i) => ({ ...i, writer: i.writer })))) === JSON.stringify(score(its.map((i) => ({ ...i, writer: writerKey(i.writer) })))), "a fixture reads back to the same score");
  const twice = structuredClone(fx); twice.strata.other.push(twice.strata.call[0]);
  assert(fromFixture(twice).problems.some((p) => /two strata/.test(p)), "an id in two strata is refused");
  const misfiled = structuredClone(fx); misfiled.items[fx.strata.call[0]].call = { level: null, due: null, by_rule: null };
  assert(fromFixture(misfiled).problems.some((p) => /reads nothing, in the call stratum/.test(p)), "a call stratum item that reads nothing is refused");
  const range = structuredClone(fx); range.items[fx.strata.call[0]].gold = L([6]);
  assert(fromFixture(range).problems.some((p) => /out of range/.test(p)), "a level off the scale is refused");
  const lines = reportLines({ ...fx, registration: registrationDigits() });
  assert(lines.some((l) => /^level precision  0\.800 \(16 of 20\)/.test(l)) && lines.at(-1)!.startsWith("verdict: PASSES"), "the report prints each half and the verdict");
  assert(lines.some((l) => /κ between the raters: level 1\.000, whether a due day is stated 1\.000 \(60 items\); the same days on 13 of the 13 both date/.test(l)), "the report prints the raters' κ and their same-day count");
  const split = structuredClone(fx); split.items[fx.strata.other[0]].second = L([3], [5]);
  assert(reportLines({ ...split, registration: registrationDigits() }).some((l) => /the same days on 12 of the 13 both date/.test(l)), "two raters dating one item differently are not the same days");
  const overlap = structuredClone(fx); overlap.items[fx.strata.call[fx.strata.call.length - 1]].second = L([], [2, 6]);
  assert(reportLines({ ...overlap, registration: registrationDigits() }).some((l) => /the same days on 12 of the 13 both date/.test(l)), "lists that share a day but differ are not the same days");
  assert(reportLines({ ...fx, registration: registrationDigits("ffffffffffffffff") }).at(-1)!.startsWith("no verdict"), "a fixture from another registration gets no verdict");
  assert(JSON.stringify(shardOf(undefined)) === "[0,1]" && JSON.stringify(shardOf("2/3")) === "[2,3]", "no shard is the whole run; k/n is read");
  for (const bad of ["3/3", "1/0", "a/b", "1"]) {
    threw = false;
    try { shardOf(bad); } catch { threw = true; }
    assert(threw, `--shard ${bad} is refused`);
  }
  threw = false;
  try { outsideRepo("texts.jsonl", "the texts file"); } catch { threw = true; }
  assert(threw, "a private file inside the repo is refused");
  threw = false;
  try { outsideRepo(join(REPO, "run.jsonl"), "the run file"); } catch { threw = true; }
  assert(threw, "a private file at the repo's root is refused");
  const otherRepo = mkdtempSync(join(tmpdir(), "ob1-3670-other-repo-"));
  try {
    mkdirSync(join(otherRepo, ".git"));
    threw = false;
    try { outsideRepo(join(otherRepo, "deep", "sheet.md"), "the sheet"); } catch { threw = true; }
    assert(threw, "a private file inside another git work tree is refused, the canonical checkout from a worktree among them");
  } finally {
    rmSync(otherRepo, { recursive: true, force: true });
  }
  assert(outsideRepo("/private/tmp/run.jsonl", "the run file") === "/private/tmp/run.jsonl", "one outside it is taken");

  // A call's outcome: only the model's own non-JSON answer is a reading of nothing; every other silence or log is a fault.
  const got = inf(3, null);
  assert("got" in outcomeOf(got, null, []) && (outcomeOf(got, null, []) as { got: Inferred }).got === got, "an answer is the model's reading");
  assert(JSON.stringify(outcomeOf(null, null, [NON_JSON])) === JSON.stringify({ got: null }), "a non-JSON answer is a reading of nothing, as the live capture states nothing");
  assert("fault" in outcomeOf(null, null, []), "null with nothing logged (an answer with no content) is a fault, not nothing");
  assert("fault" in outcomeOf(null, null, ["inferPriority: the request timed out (OB1_LLM_TIMEOUT)"]), "a provider failure is a fault");
  assert("fault" in outcomeOf(null, null, ["inferPriority: HTTP 500: the body was not valid JSON"]), "a provider failure whose body says not valid JSON is still a fault");
  assert("fault" in outcomeOf(null, new Error("boom"), []), "a thrown error is a fault");
  assert("got" in outcomeOf(got, null, ["capture: something else"]), "a line another module logs is not inferPriority's fault");

  // A run's lines.
  const rl = (n: number, over: Partial<{ prompt_version: number; model: string }> = {}) =>
    ({ id: id(n), at: tue.toISOString(), writer: "w", call: C(null), level_phrase: null, due_phrase: null, ms: 1, prompt_version: INFER_PROMPT_VERSION, ...over });
  assert(checkRunLines([rl(1), rl(2)], [{ id: id(1) }, { id: id(2) }]).length === 0, "a whole run of one version and one model is sound");
  assert(checkRunLines([rl(1), rl(1)], null).some((p) => /ids twice/.test(p)), "a run listing an id twice is refused");
  assert(checkRunLines([rl(1), rl(2, { prompt_version: INFER_PROMPT_VERSION + 1 })], null).some((p) => /prompt versions/.test(p)), "a run of two prompt versions is refused");
  assert(checkRunLines([rl(1, { model: "a@x t=0" }), rl(2, { model: "b@x t=0" })], null).some((p) => /mixes models/.test(p)), "a run of two models is refused");
  assert(checkRunLines([rl(1, { model: "a@x t=0" }), rl(2)], null).some((p) => /mixes models/.test(p)), "a recorded model beside unrecorded lines is refused");
  assert(checkRunLines([{ ...rl(1), infer_hash: "aaa" }, { ...rl(2), infer_hash: "bbb" }], null).some((p) => /mixes the inference's source/.test(p))
      && checkRunLines([{ ...rl(1), infer_hash: "aaa" }, { ...rl(2), infer_hash: "aaa" }], null).length === 0, "a run mixing two drafts of the inference's source is refused, one source taken");
  assert(/^[0-9a-f]{12}$/.test(inferHash()), "the inference's source is hashed to 12 hex digits");
  assert(checkRunLines([rl(1)], [{ id: id(1) }, { id: id(2) }]).some((p) => /lacks 1 of the population's 2/.test(p)), "a run short of the population is refused");
  assert(checkRunLines([rl(1), rl(2)], [{ id: id(1) }]).some((p) => /1 ids the population no longer does/.test(p)), "a run holding a thought the population no longer does is refused");

  // The drawn sheet is blind: nothing of a call or its phrases reaches it.
  const runRows = Array.from({ length: 30 }, (_, i) => ({ ...rl(i), call: i < 10 ? C(3, 2) : C(null), level_phrase: i < 10 ? "QQLEVELPHRASE" : null, due_phrase: i < 10 ? "QQDUEPHRASE" : null }));
  const pop = runRows.map((r) => ({ id: r.id, at: r.at, writer: "w", text: `text of ${r.id}` }));
  const drawn = drawSheet(runRows, pop);
  assert(drawn.picked.length === 30 && drawn.short.length === 2, "the sheet takes a short population whole");
  assert(!/QQLEVELPHRASE|QQDUEPHRASE|stratum/.test(drawn.sheet), "the sheet holds nothing of the calls' phrases or the strata");
  assert(drawn.sheet === renderSheet(drawn.picked.map((p) => ({ id: p.id, at: tue, text: `text of ${p.id}` }))), "the sheet is the drawn ids, capture days and texts alone, in the draw's order");
  assert(runRows.every((r) => drawn.sheet.includes(`text of ${r.id}`)), "the sheet holds every drawn text");

  // A filled sheet is tied to the draw.
  const fill = (sheet: string) => sheet.replaceAll("level: \ndue: ", "level: -\ndue: -");
  const pickedAt = drawn.picked.map((p) => ({ id: p.id, at: tue.toISOString() }));
  const fine = sheetLabels(fill(drawn.sheet), pickedAt);
  assert(fine.problems.length === 0 && fine.labels.size === 30, "a filled sheet of the draw is taken");
  assert(sheetLabels(fill(drawn.sheet), pickedAt.slice(1)).problems.some((p) => /not in the draw/.test(p)), "a sheet item outside the draw is refused");
  assert(sheetLabels(fill(drawn.sheet), [...pickedAt, { id: id(99), at: tue.toISOString() }]).problems.some((p) => /1 drawn items are not on the sheet/.test(p)), "a drawn item missing from the sheet is refused");
  const moved = fill(drawn.sheet).replace("captured: Tuesday 2026-11-03 (UTC)", "captured: Monday 2026-11-02 (UTC)");
  assert(sheetLabels(moved, pickedAt).problems.some((p) => /captured 2026-11-02 on the sheet, 2026-11-03 in the run/.test(p)), "a sheet item whose captured day is not the run's is refused");

  // The reply file: drawn beside the sheet, read back alike, tied to the draw.
  const replies = renderAnswers(drawn.picked.map((p) => p.id));
  assert(replies.split("\n").filter((l) => /^\d{3} /.test(l)).length === 30 && replies.includes(`001 ${drawn.picked[0].id} |  | `), "the reply file has one blank line per drawn item, in the sheet's order");
  assert(!isSheet(replies) && isSheet(drawn.sheet), "a reply file is told from a sheet");
  const answered = replies.replace(/\|  \| $/gm, "| - | -").replace(`001 ${drawn.picked[0].id} | - | -`, `001 ${drawn.picked[0].id} | High, urgent | 2026-11-06`);
  const viaReplies = filledLabels(answered, pickedAt);
  assert(viaReplies.problems.length === 0 && viaReplies.labels.size === 30, "a filled reply file of the draw is taken");
  assert(JSON.stringify(viaReplies.labels.get(drawn.picked[0].id)) === JSON.stringify(L([3, 4], [3])), "a reply's due day counts from its run line's capture day, as the sheet's does");
  const viaSheet = filledLabels(fill(drawn.sheet), pickedAt);
  assert(viaSheet.problems.length === 0 && [...viaSheet.labels.keys()].every((k) => JSON.stringify(viaSheet.labels.get(k)) === JSON.stringify(L([]))), "a filled sheet is still read as a sheet");
  assert(filledLabels(replies, pickedAt).problems.filter((p) => /blank/.test(p)).length === 60, "an unfilled reply file is refused, every blank named");
  assert(filledLabels(answered.replace(/^030 .*\n/m, ""), pickedAt).problems.some((p) => /1 drawn items are not in the reply file/.test(p)), "a reply file missing a drawn item is refused");
  assert(filledLabels(answered + `031 ${id(99)} | - | -\n`, pickedAt).problems.some((p) => /item 031 .*not in the draw/.test(p)), "a reply for an id outside the draw is refused");
  assert(filledLabels(answered + answered.split("\n").find((l) => l.startsWith("030 "))! + "\n", pickedAt).problems.some((p) => /listed twice/.test(p)), "a reply listed twice is refused");
  assert(filledLabels(answered + "030 high -\n", pickedAt).problems.some((p) => /not "NNN <id> \| level \| due"/.test(p)), "a line that is not a reply line is refused");
  assert(filledLabels(answered.replace(`| High, urgent | 2026-11-06`, `| hihg | Friday`), pickedAt).problems.filter((p) => /level "hihg"|due "Friday"/.test(p)).length === 2, "a misspelt level and a day that is not a date are refused in a reply");
  assert(JSON.stringify(readAnswer("-", "2026-11-04", tue, "x")) === JSON.stringify({ label: L([], [1]) }) && "problems" in readAnswer("", "-", tue, "x"), "one item's answers read alike from either file");

  // The draw's reports: the population by writer, and the sheet's size.
  const mk = makeupLines([...runRows.slice(0, 3).map((r) => ({ ...r, writer: "hook" })), { ...runRows[20], writer: "notes" }]);
  assert(JSON.stringify(mk) === JSON.stringify(["  hook: 3 texts, 3 calls", "  notes: 1 texts, 0 calls"]), "the makeup counts each writer's texts and calls, largest first");
  const sz = sizeLines(["a".repeat(1_000), "b".repeat(30_000), "c".repeat(2_000)]);
  assert(/^sheet: 3 items, 33,000 characters, median item 2,000; about 0\.6 h to read every word .*, 0\.5 h of it the 1 long items$/.test(sz[0]), "the size says the characters, the median item and a reading estimate, the long items' share apart");
  assert(sz.length === 2 && /item 002 \(30,000 characters\)/.test(sz[1]) && !/item 001|item 003/.test(sz[1]), "only an item past the long line is flagged, by its sheet number");
  assert(sizeLines(["x"]).length === 1, "a sheet with no long item flags none");

  // A report only at the pinned registration, on this prompt version.
  const otherPrompt = reportLines({ ...fx, registration: registrationDigits(), prompt_version: INFER_PROMPT_VERSION + 1 }).at(-1)!;
  assert(otherPrompt.startsWith(`verdict on prompt v${INFER_PROMPT_VERSION + 1}, not the shipped v${INFER_PROMPT_VERSION}, so it gates nothing: PASSES`), "a fixture measured on another prompt version gets a verdict that gates nothing");
  assert(reportLines({ ...fx, registration: registrationDigits(), prompt_version: INFER_PROMPT_VERSION }).at(-1)!.startsWith("verdict: PASSES — count_inferred may be turned on"), "a fixture on the shipped prompt gets the verdict that gates");

  // The development check.
  const devRun = (call: (i: Item) => Call, phrase = "QQ") => Object.entries(fx.items).map(([iid]) => ({ ...rl(0), id: iid, writer: "w",
    call: call(fromFixture(fx).items.find((x) => x.id === iid)!), level_phrase: phrase, due_phrase: phrase, prompt_version: 2 }));
  const asGold = devLines(fx, devRun((i) => ({ level: i.gold.levels[0] ?? null, due: i.gold.dues[0] ?? null, byRule: null })), "abc");
  assert(asGold[0].startsWith("development check, prompt v2 over the 60 frozen items (no verdict") && asGold.includes("items where the run reads a half the gold doesn't: 0 (a level on 0, a due day on 0)"), "a run reading exactly the gold strays nowhere, and says it is no verdict");
  assert(asGold.some((l) => /^level reads the gold agrees with  1\.000 \(23 of 23\)/.test(l)) && asGold.some((l) => /^the gold's due days read          13 of 13$/.test(l)), "it scores each half over the run's calls and counts the gold's reads");
  const allHigh = devLines(fx, devRun(() => ({ level: 3, due: null, byRule: null })), "abc");
  assert(allHigh.some((l) => /^High where the gold reads none    0\.617 \(37 of 60\)/.test(l)) && allHigh.includes("items where the run reads a half the gold doesn't: 37 (a level on 37, a due day on 0)") && allHigh.includes("the gold's levels read            3 of 23"), "a run reading High everywhere strays on every item the gold reads no level in");
  assert(allHigh.some((l) => /^  level 3 on (session_hook|claude_code) [0-9a-f]{8}: "QQ"$/.test(l)), "each stray names its writer, id and phrase");
  const bothHalves = devLines(fx, devRun(() => ({ level: 3, due: 5, byRule: null })), "abc");
  assert(bothHalves.includes("items where the run reads a half the gold doesn't: 57 (a level on 37, a due day on 47)"),
    "an item the run reads both halves of, where the gold reads neither, counts once, each half apart");
  assert(devLines(fx, devRun(() => C(null)).slice(1))[0].startsWith("the run lacks 1 of the fixture's 60"), "a run short of the fixture is refused");
  // The run's source named, and a run from another draft of the inference said to be one (review pass 4).
  const sourced = (hash: string | undefined) => devRun(() => C(null)).map((l) => ({ ...l, infer_hash: hash }));
  assert(devLines(fx, sourced("abc"), "abc")[1] === "the run's inference source abc, the current one"
      && devLines(fx, sourced("old"), "abc")[1] === "the run's inference source old, not the current abc: re-run it to score this tree"
      && devLines(fx, sourced(undefined), "abc")[1] === "the run's inference source unrecorded, not the current abc: re-run it to score this tree",
    "the development check names the run's inference source, and says when it is not the tree's");
  // A run line states a call as the capture states an agent's: a marked half is dropped (forWriter).
  const textAt = { id: id(1), at: tue.toISOString(), writer: "session-hook", text: "x" };
  const citedLine = runLineOf(textAt, { level: { value: 2, word: "medium", phrase: "Medium", cited: true }, due: { day: "2026-11-06", phrase: "by Friday", by: "rule", floored: true } }, 5, "m", "h");
  const plainLine = runLineOf(textAt, { level: { value: 3, word: "high", phrase: "High" }, due: { day: "2026-11-06", phrase: "by Friday", by: "rule" } }, 5, "m", "h");
  assert(JSON.stringify(citedLine.call) === JSON.stringify({ level: null, due: null, byRule: null }) && citedLine.level_phrase === "Medium"
      && JSON.stringify(plainLine.call) === JSON.stringify({ level: 3, due: 3, byRule: true }) && plainLine.infer_hash === "h" && plainLine.model === "m" && plainLine.prompt_version === INFER_PROMPT_VERSION,
    "a run line drops a cited level and a floored day as the capture does for an agent, and keeps an unmarked call");
  assert(!reportLines({ ...fx, registration: registrationDigits("ffffffffffffffff") }).at(-1)!.startsWith("verdict"), "a fixture labelled under another registration gets no verdict");
  assert(!reportLines({ ...fx, registration: registrationDigits("eeeeeeeeeeeeeeee") }, "eeeeeeeeeeeeeeee").at(-1)!.startsWith("verdict"), "a fixture and a rules file moved together, away from the pinned registration, get no verdict");

  // ── SMD-4226 PR 2: the second registration ──
  const src2 = readFileSync(join(HERE, "inferred-priority-v2.ts"), "utf8");
  assert(registrationHashV2(src2.replace("kappaMin: 0.6", "kappaMin: 0.5")) !== registrationHashV2(src2)
      && registrationHashV2(src2.replace("a day before the capture day", "a day long past")) !== registrationHashV2(src2)
      && registrationHashV2(src2.replace("calls: 60, others: 60, seed: \"smd-4226-pr2\"", "calls: 60, others: 30, seed: \"smd-4226-pr2\"")) !== registrationHashV2(src2),
    "a moved pilot gate, convention or draw moves SMD-4226's registration");
  assert(registrationHashV2(src2.replace("export function pilotProblems", "export function pilotProblems ")) === registrationHashV2(src2), "the pilot record's checks are outside it");
  assert(registrationHashV2(src2) !== registrationHash(src), "the two registrations hash their own sections");
  if (REGISTERED_V2 === null) {
    assert(PILOT_DIGEST === null, "before the pin no pilot digest is registered");
    assert(PINNED_RUN === null, "before the pin no run is pinned");
  } else {
    assert(registrationHashV2() === REGISTERED_V2, `SMD-4226's registered section is the pinned one (${registrationHashV2()} = ${REGISTERED_V2})`);
    assert(PINNED_RUN !== null && /^[0-9a-f]{12}$/.test(PINNED_RUN.source) && PINNED_RUN.model.length > 0, "the pin names the run it reads: its source and model");
    const pp = pinProblems(readPilot(), conventionsDigest(), PILOT_DIGEST, PINNED_RUN);
    assert(pp.length === 0, `the pin followed a pilot round that passed under these conventions, its items registered (${pp.join("; ")})`);
  }
  assert(DRAW_V2.calls === 60 && DRAW_V2.others === 60 && PILOT.calls === 5 && PILOT.others === 5 && PILOT.kappaMin === 0.6 && DUE_LIST_BOUND === 2,
    "the maintainer's 2026-11-13 choices: 60 calls and 60 others, a pilot of 5 and 5 gated at κ 0.6, due lists bounded at 2 in the report");
  assert(CAPTURES_SQL_V2.includes(`'frame', '${FRAME_MARK}'`) && FRAME_MARK === `capture-path:${digest16(CAPTURES_SQL_V2.replace(FRAME_MARK, "{FRAME}"))}`,
    "SMD-4226's population lines carry its frame's mark, a digest of the SQL's own form, so another draft's texts file is refused");
  const marked = [{ frame: FRAME_MARK }, { frame: FRAME_MARK }];
  threw = false;
  try { framed(M4226, [...marked, {}]); } catch (e) { threw = /1 of the 3 texts are not SMD-4226's frame \(frame unmarked first\)/.test(String(e)); }
  const framedLength = (m: Measure, xs: { frame?: string }[]) => { try { return framed(m, xs).length; } catch { return -1; } };
  assert(threw && framedLength(M4226, marked) === 2 && framedLength(M3670, [{}]) === 1, "a texts file of another frame is refused for SMD-4226; SMD-3670 reads its own unmarked");
  assert(/actor_kind' = 'agent'/.test(CAPTURES_SQL_V2) && /metadata \? 'topics' OR t\.metadata \? 'metadata_extraction_failed'/.test(CAPTURES_SQL_V2) && /supersedes = t\.id/.test(CAPTURES_SQL_V2),
    "SMD-4226's frame is the capture path: rows capture's extraction tagged, current");
  assert(CONVENTIONS_V2.length === 8 && /IS one ticket's own record/.test(CONVENTIONS_V2[1]) && /severity/.test(CONVENTIONS_V2[2]) && /earliest day/.test(CONVENTIONS_V2[6]),
    "conventions v2 carry the ticket's own record, a finding's severity and floors");
  const seenFx = JSON.parse(readFileSync(SEEN_FIXTURE, "utf8")) as { probe: string[] };
  const seen = seenIds(JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture, seenFx);
  assert(seenFx.probe.length === 60 && seen.size === 173 && idsDigest(seen) === SEEN_DIGEST, `the seen ids are SMD-3670's 120 and its 60-item probe, 173 distinct, as registered (${idsDigest(seen)})`);
  assert(idsDigest(["b", "a", "a"]) === idsDigest(["a", "b"]), "an id set's digest ignores order and repeats");
  assert(conventionsDigest() !== conventionsDigest([...CONVENTIONS_V2, "x"]) && /^[0-9a-f]{16}$/.test(conventionsDigest()), "the conventions' digest moves with them");
  assert(fromDigits(toDigits("0af3")) === "0af3", "a digest round-trips its digits");
  assert(runExcluded(M4226).size === 173 && runExcluded(M3670).size === 0, "SMD-4226's run leaves the seen ids out; SMD-3670's leaves nothing out");
  const refusal = (m: Measure, pinned = PINNED_RUN, pilotRecord = readPilot()) => { try { refuseUnpinned(m, "a sheet is drawn", pinned, pilotRecord); return ""; } catch (e) { return String(e); } };
  const pinnedCopy = { ...M4226, registered: registrationHashV2(), hash: () => registrationHashV2() };
  assert(REGISTERED_V2 !== null || /not pinned yet: a sheet is drawn only after the pin/.test(refusal(M4226)), "SMD-4226's draw is refused before its pin");
  assert(/not the pinned ffff/.test(refusal({ ...pinnedCopy, registered: "ffff" })) && refusal(M3670) === "", "a draw is refused at another registration; SMD-3670's at its own is taken");
  assert(PINNED_RUN !== null || /PINNED_RUN is not set/.test(refusal(pinnedCopy)), "SMD-4226's draw at its registration is refused until the pin names its run");
  const treeRun = { source: inferHash(), model: "m@x t=0", digest: "0".repeat(16), behaviour: "b".repeat(16) };
  assert(/no pilot round yet/.test(refusal(pinnedCopy, treeRun, null)) && /no pilot round yet/.test(refusal(pinnedCopy, { ...treeRun, source: "000000000000" }, null)),
    "at its registration, SMD-4226's draw is refused without a pilot that allows the pin, whatever the tree's inference (the verdict says whether it gates)");

  // The measure, and one request at a time.
  assert(measureOf(undefined) === M3670 && measureOf("smd-3670") === M3670 && measureOf("smd-4226") === M4226, "--measure names a measurement, SMD-3670's by default");
  threw = false;
  try { measureOf("smd-9999"); } catch { threw = true; }
  assert(threw, "an unknown measurement is refused");
  assert(M4226.oneAtATime && !M3670.oneAtATime && M4226.sheet.conventions === CONVENTIONS_V2 && M4226.draw === DRAW_V2 && M4226.fixture !== M3670.fixture, "each measure carries its own conventions, draw and fixture");
  threw = false;
  try { shardFor(M4226, "0/3"); } catch { threw = true; }
  assert(threw && shardFor(M4226, undefined).join() === "0,1" && shardFor(M4226, "0/1").join() === "0,1" && shardFor(M3670, "1/3").join() === "1,3",
    "SMD-4226's run refuses shards; SMD-3670's dev runs keep them");
  const shardLine = runLineOf(textAt, null, 5, "m", "h"), shardLine3 = runLineOf(textAt, null, 5, "m", "h", "2/3");
  assert(shardLine.shard === "0/1" && shardLine3.shard === "2/3", "a run line records its shard");
  const sl = (n: number, shard?: string) => ({ ...rl(n), shard, text_digest: digest16(`text ${n}`), measure: "smd-4226" });
  assert(checkRunLines([sl(1, "0/1"), sl(2, "0/1")], null, true).length === 0, "an unsharded run is taken one request at a time");
  assert(checkRunLines([sl(1, "0/1"), sl(2, "1/3")], null, true).some((p) => /1 lines were not run one request at a time \(shard 1\/3 first\)/.test(p)), "a sharded line is refused");
  assert(checkRunLines([sl(1)], null, true).some((p) => /shard unrecorded/.test(p)) && checkRunLines([sl(1, "1/3")], null).length === 0, "an unrecorded shard is refused one at a time, and a shard is no fault otherwise");
  assert(checkRunLines([sl(1, "0/1")], null, true, INFER_PROMPT_VERSION).length === 0 && checkRunLines([{ ...sl(1, "0/1"), prompt_version: 9 }], null, true, 9).length === 0
      && checkRunLines([sl(1, "0/1")], null, true, 9).some((p) => /not 9 alone/.test(p)), "a run is checked against the prompt version asked for");
  assert(checkRunLines([{ ...sl(1, "0/1"), text_digest: undefined }], null, true).some((p) => /1 lines record no text digest/.test(p)) && checkRunLines([rl(1)], null).length === 0,
    "one at a time, a line with no text digest is refused; SMD-3670's lines carry none");
  const popText = [{ id: id(1), text: "text 1" }, { id: id(2), text: "text 2, edited since" }];
  assert(checkRunLines([sl(1, "0/1"), sl(2, "0/1")], popText, true).some((p) => /1 texts changed since the run \(10000000 first\)/.test(p))
      && checkRunLines([sl(1, "0/1")], [popText[0]], true).length === 0, "a text edited in place since the run is refused; one unchanged is taken");
  assert(runLineOf(textAt, null, 5, "m", "h").text_digest === digest16("x") && runLineOf({ ...textAt, ancestors: [id(3)] }, null, 5, "m", "h").ancestors?.join() === id(3)
      && runLineOf(textAt, null, 5, "m", "h").ancestors === undefined, "a run line records its text's digest, and its thought's ancestors when listed");
  assert(borrowedProblem() === null && /SMD-3670's registered section, which SMD-4226 borrows .* is ffff, not the pinned/.test(borrowedProblem("ffff") ?? ""), "SMD-4226's steps check the section they borrow");

  // The inference's behaviour (the maintainer, 2026-12-23).
  const legacy = { ...inferModule } as Record<string, unknown>;
  delete legacy.inferRequest;
  assert(treeBehaviour() === behaviourDigest(legacy as never) && /^[0-9a-f]{16}$/.test(treeBehaviour()),
    "a source without inferRequest is fingerprinted by the same request, built field for field: a refactor of how it is built moves nothing");
  const wrapped = { ...inferModule, readAnswer: (a: unknown, t: string, d: string) => inferModule.readAnswer(a, t, d) };
  assert(behaviourDigest(wrapped as never) === treeBehaviour(), "a reading reached another way, the same on every probe, leaves the behaviour");
  const shifted = (over: Record<string, unknown>) => behaviourDigest({ ...inferModule, ...over } as never);
  assert(behaviourDigest({ ...legacy, INFER_PROMPT: inferModule.INFER_PROMPT + " " } as never) !== treeBehaviour() && shifted({ INFER_PROMPT_VERSION: 3 }) !== treeBehaviour()
      && shifted({ inferRequest: (t: string, d: string, c: never) => ({ ...(inferModule.inferRequest(t, d, c) as object), temperature: 0.1 }) }) !== treeBehaviour(),
    "a moved prompt, version or request field moves the behaviour");
  assert(shifted({ readAnswer: (a: unknown, t: string, d: string) => ({ ...inferModule.readAnswer(a, t, d), level: null }) }) !== treeBehaviour()
      && shifted({ forWriter: (i: never) => i }) !== treeBehaviour(), "a moved reading or writer rule moves the behaviour");
  const cut = (pred: (r: { cited?: boolean; floored?: boolean }) => boolean) => shifted({ readAnswer: (a: unknown, t: string, d: string) => {
    const r = inferModule.readAnswer(a, t, d) as { level: { cited?: boolean } | null; due: { floored?: boolean } | null };
    return { level: r.level && pred(r.level) ? { ...r.level, cited: undefined } : r.level, due: r.due && pred(r.due) ? { ...r.due, floored: undefined } : r.due };
  } });
  assert(cut((x) => x.cited === true) !== treeBehaviour() && cut((x) => x.floored === true) !== treeBehaviour(), "the probes reach the cited-label and the floor guards");

  // The frame's ancestry, and a run repaired.
  assert(CAPTURES_SQL_V2.includes("'ancestors', (SELECT coalesce(json_agg(a.id)") && /WITH RECURSIVE a\(id, depth\)/.test(CAPTURES_SQL_V2), "the frame lists each row's ancestors through supersedes");
  const seenSet = new Set([id(7)]);
  assert(seenOrAfter({ id: id(7) }, seenSet) && seenOrAfter({ id: id(8), ancestors: [id(9), id(7)] }, seenSet) && !seenOrAfter({ id: id(8), ancestors: [id(9)] }, seenSet) && !seenOrAfter({ id: id(8) }, seenSet),
    "a seen text and any row superseding it, at any remove, are left out; others kept");
  const fr = (id_: string, ancestors?: string[]) => ({ id: id_, frame: FRAME_MARK, ancestors });
  assert(frameOf(M4226, [fr(id(7)), fr(id(8), [id(7)]), fr(id(9), [])], seenSet).map((t) => t.id).join() === id(9), "SMD-4226's population drops a seen text and its successor");
  const rlp = (n: number, text: string) => ({ ...rl(n), shard: "0/1", infer_hash: "src000000000", model: "m@x t=0", text_digest: digest16(text) });
  const pruned = pruneRun([rlp(1, "a"), rlp(2, "b"), rlp(3, "c")], [{ id: id(1), text: "a" }, { id: id(2), text: "b, edited" }], "src000000000", "m@x t=0");
  assert(pruned.kept.map((l) => l.id).join() === id(1) && pruned.gone === 1 && pruned.changed === 1, "a run file drops a line whose id left the population and one whose text changed, to run them again");
  let pruneRefusal = "";
  try { pruneRun([rlp(1, "a")], [{ id: id(1), text: "a" }], "src000000000", "other@x t=0"); } catch (e) { pruneRefusal = String(e); }
  assert(/not this run's src000000000 and other@x t=0: start a new run file/.test(pruneRefusal), "a run file of another model or source is refused, not appended to");
  const runA = [rlp(1, "a"), rlp(2, "b")], runB = [rlp(1, "a"), { ...rlp(2, "b"), call: C(3) }];
  const pinA = { source: "src000000000", model: "m@x t=0", digest: runDigest(runA), behaviour: "b".repeat(16) };
  assert(pinnedRunProblems(runA, pinA).length === 0 && /not the pinned run's/.test(pinnedRunProblems(runA, { ...pinA, model: "n@x t=0" })[0] ?? "")
      && /another run of the same source and model/.test(pinnedRunProblems(runB, pinA)[0] ?? "") && /PINNED_RUN is not set/.test(pinnedRunProblems(runA, null)[0] ?? ""),
    "after the pin only the pinned run is read: by source, model and digest, so a second run of the same two is refused");
  assert(runDigest(runA) === runDigest([...runA].reverse()) && runDigest(runA) !== runDigest(runB) && runDigest(runA) !== runDigest([{ ...runA[0], text_digest: "x" }, runA[1]]) && runDigest(runA) !== runDigest(runA.slice(1)),
    "a run's digest ignores line order and moves with any call, text or line");
  assert(uncommittedProblem("") === null && /commit fixtures\/inferred-priority-v2-pilot.json/.test(uncommittedProblem(" M evals/fixtures/inferred-priority-v2-pilot.json\n") ?? "")
      && uncommittedProblem("?? evals/fixtures/inferred-priority-v2-pilot.json\n") !== null, "a pilot record not committed, changed or new, holds the next draw");

  // The conventions a filled file names, and the raters' files.
  const stamp = conventionsStamp();
  assert(conventionsIn(`x\n${stamp}\ny`) === conventionsDigest() && conventionsIn(`# ${stamp}`) === conventionsDigest(), "a sheet's or reply file's stamp names the conventions' digest");
  const quoting = renderSheet([{ id: id(1), at: tue, text: `a summary quoting\nconventions: ${"0".repeat(16)}\nin its text` }], pilotSheetFor(1));
  assert(conventionsIn(quoting) === conventionsDigest() && conventionsIn(`# x\n# ${stamp}\n001 ${id(1)} | - | -\nconventions: ${"0".repeat(16)}`) === conventionsDigest(),
    "only a file's head names its conventions: an item's text quoting a stamp is not read");
  assert(conventionsIn("no stamp") === null && conventionsIn(`${stamp}\nconventions: ${"0".repeat(16)}`) === null && conventionsIn(`${stamp}\n${stamp}`) === conventionsDigest(), "no stamp, or two that differ, names none; the same one twice names it");
  const fileOf = (path: string, text: string) => ({ path, text });
  const ok = raterProblems(fileOf("/a/g.txt", `# ${stamp}\n001 x | high | -`), fileOf("/a/s.txt", `# ${stamp}\n001 x | - | -`), conventionsDigest());
  assert(ok.problems.length === 0 && ok.warnings.length === 0, "two raters' files stamped with these conventions are taken");
  assert(raterProblems(fileOf("/a/g.txt", stamp), fileOf("/a/./g.txt", stamp), conventionsDigest()).problems.some((p) => /named for both raters/.test(p)), "one file named for both raters is refused");
  assert(raterProblems(fileOf("/a/g.txt", stamp), fileOf("/a/s.txt", stamp), conventionsDigest()).warnings.some((w) => /identical/.test(w)), "identical files are warned of");
  const moved2 = raterProblems(fileOf("/a/g.txt", `# conventions: ${"0".repeat(16)}`), fileOf("/a/s.txt", "no stamp"), conventionsDigest()).problems;
  assert(moved2.length === 2 && /names conventions 0{16}, not these/.test(moved2[0]) && /names conventions none/.test(moved2[1]), "a file of other conventions, or none named, is refused: conventions amended while the raters labelled");
  const runDir = mkdtempSync(join(tmpdir(), "smd-4226-run-"));
  try {
    const runFile = join(runDir, "run.jsonl");
    const draftLines = [1, 2].map((n) => ({ ...rl(n), shard: "0/1", infer_hash: "draft0000000", text_digest: digest16(`t${n}`), measure: "smd-4226" }));
    writeFileSync(runFile, draftLines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const unpinned = { ...M4226, registered: null };
    const linesOrRefusal = (record: PilotFixture | null) => { try { return measuredLines(unpinned, runFile, null, record).length; } catch (e) { return String(e); } };
    const refusedRun = String(linesOrRefusal(null));
    const boundTo = (lines: typeof draftLines): PilotFixture => ({ generated: "g", note: "n", rounds: [drawnRound(1, [{ id: id(1601), stratum: "call" }], conventionsDigest(), "draft0000000", "m", runDigest(lines))] });
    assert(linesOrRefusal(boundTo(draftLines)) === 2 && /the run pilot round 1 was drawn from/.test(String(linesOrRefusal(boundTo(draftLines.slice(1))))),
      "once a round is drawn, the steps read the run it was drawn from, whatever the tree's inference, and no other");
    const v3 = draftLines.map((l) => ({ ...l, prompt_version: MEASURED_PROMPT_VERSION_V2 + 1 }));
    const v3File = join(runDir, "run-v3.jsonl");
    writeFileSync(v3File, v3.map((l) => JSON.stringify(l)).join("\n") + "\n");
    let v3Refusal = "";
    try { measuredLines(unpinned, v3File, null, boundTo(v3)); } catch (e) { v3Refusal = String(e); }
    assert(/the run holds prompt versions 3, not 2 alone/.test(v3Refusal), "SMD-4226 reads only a run of prompt v2, its registration's, whatever the tree's version");
    assert(/made by inference source draft0000000, not this tree's/.test(refusedRun) && (() => { try { return measuredLines(M3670, runFile, null).length; } catch { return -1; } })() === 2,
      "SMD-4226's steps refuse a run made by another draft of the inference; SMD-3670's read it");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
  assert(sourceProblems([{ ...rl(1), infer_hash: "aaa" }], "aaa").length === 0 && /made by inference source bbb, not this tree's aaa/.test(sourceProblems([{ ...rl(1), infer_hash: "aaa" }, { ...rl(2), infer_hash: "bbb" }], "aaa")[0] ?? "")
      && /source unrecorded/.test(sourceProblems([rl(1)], "aaa")[0] ?? ""), "SMD-4226 reads only a run made by this tree's inference");

  // The pilot gate.
  const G = (cats: string) => [...cats].map((c) => (c === "-" ? L([]) : c === "d" ? L([], [1]) : L([Number(c)])));
  assert(pilotGate(G("0123-0123-"), G("0123-0123-")).passes && pilotGate(G("0123-0123-"), G("0123-0123-")).level === 1, "full agreement passes at κ 1");
  const allNone = pilotGate(G("----------"), G("----------"));
  assert(allNone.level === null && allNone.due === null && allNone.passes, "both raters reading none throughout is full agreement: undefined κ passes");
  assert(pilotGate(G("22222-----"), G("2222-2----")).passes && pilotGate(G("22222-----"), G("2222-2----")).level! >= 0.6, "κ 0.6 (8 of 10 at chance 0.5) passes");
  assert(!pilotGate(G("22222-----"), G("222--22---")).passes, "κ 0.2 fails");
  const aboveCeiling = pilotGate(G("4444455555"), G("5555544444"));
  assert(aboveCeiling.level === null && aboveCeiling.passes, "urgent against critical is full agreement at the ceiling, as the score reads them");
  const dueSplit = pilotGate(G("ddddd-----"), G("dd---ddd--"));
  assert(dueSplit.level === null && !dueSplit.passes, "a split on whether a due day is stated fails the gate though no level is read");

  // The bounded due read.
  assert(dueReadBounded(C(null, 3), L([], [3, 5])) && !dueReadBounded(C(null, 3), L([], [1, 3, 5])) && dueRead(C(null, 3), L([], [1, 3, 5])) && !dueReadBounded(C(null, null), L([], [3])),
    "the bounded reading takes a list of 2 and drops a list of 3, which the bar still reads");

  // The pilot record, its rounds and the pin.
  const ids10 = (from: number) => Array.from({ length: 10 }, (_, i) => id(from + i));
  const roundOf = (n: number, from: number, agree: boolean, conv = conventionsDigest()) => {
    const pk = ids10(from).map((x, i) => ({ id: x, stratum: (i < 5 ? "call" : "other") as "call" | "other" }));
    const gold = new Map(pk.map((x, i) => [x.id, G("0123-0123-")[i]])), second = new Map(pk.map((x, i) => [x.id, (agree ? G("0123-0123-") : G("----------"))[i]]));
    return pilotRound(n, pk, gold, second, conv);
  };
  const before = "1".repeat(16);   // the conventions round 1 failed under, amended since
  const r1 = roundOf(1, 500, false, before), r2 = roundOf(2, 600, true);
  assert(!r1.passes && r2.passes && r2.kappa_level === 1 && r2.strata.call.length === 5 && fromDigits(r2.conventions) === conventionsDigest(), "a round records its strata, κ, gate and conventions");
  const rec = (rounds: PilotFixture["rounds"]): PilotFixture => ({ generated: "g", note: "n", rounds });
  const digestOf = (p: PilotFixture) => idsDigest(pilotIds(p));
  assert(pilotProblems(rec([r1, r2])).length === 0 && pinProblems(rec([r1, r2]), conventionsDigest(), digestOf(rec([r1, r2]))).length === 0, "a failed round then a passed one under these conventions allows the pin");
  assert(pinProblems(null, conventionsDigest(), null)[0].startsWith("no pilot round yet"), "no pin before a pilot");
  const srcRound = pilotRound(1, ids10(950).map((x, i) => ({ id: x, stratum: (i < 5 ? "call" : "other") as "call" | "other" })),
    new Map(ids10(950).map((x) => [x, L([])])), new Map(ids10(950).map((x) => [x, L([])])), conventionsDigest(), "5c0000000000", "m@x t=0 r={}", "0".repeat(16));
  const runOK = { source: "5c0000000000", model: "m@x t=0 r={}", digest: "0".repeat(16), behaviour: "b".repeat(16) };
  assert(fromDigits(srcRound.infer_source ?? []) === "5c0000000000" && fromDigits(srcRound.infer_model ?? []) === digest16("m@x t=0 r={}")
      && pinProblems(rec([srcRound]), conventionsDigest(), digestOf(rec([srcRound])), runOK).length === 0
      && pinProblems(rec([srcRound]), conventionsDigest(), digestOf(rec([srcRound])), { ...runOK, source: "0e0000000000" }).some((p) => /drawn from a run of source 5c0000000000, not the pinned 0e0000000000/.test(p))
      && pinProblems(rec([srcRound]), conventionsDigest(), digestOf(rec([srcRound])), { ...runOK, model: "n@x t=0 r={}" }).some((p) => /another model than the pinned n@x/.test(p))
      && pinProblems(rec([srcRound]), conventionsDigest(), digestOf(rec([srcRound])), { ...runOK, digest: "1".repeat(16) }).some((p) => /drawn from another run than the pinned 1{16}/.test(p))
      && pinProblems(rec([r2]), conventionsDigest(), digestOf(rec([r2])), runOK).some((p) => /source unrecorded/.test(p)),
    "a round records its run's source and model, and the pin refuses a round drawn from another run");
  assert(pinProblems(rec([r2]), conventionsDigest(), digestOf(rec([r2]))).some((p) => /round 2 is listed 1th/.test(p)), "no pin on an unsound pilot record");
  assert(pinProblems(rec([r2, { ...r1, round: 2 }]), conventionsDigest(), digestOf(rec([r1, r2]))).some((p) => /round 2 failed the gate/.test(p)), "no pin after a failed last round");
  assert(pinProblems(rec([r1, roundOf(2, 600, true, "0".repeat(16))]), conventionsDigest(), digestOf(rec([r1, r2]))).some((p) => /conventions changed after pilot round 2/.test(p)), "no pin when the conventions moved after the passing round");
  assert(pinProblems(rec([r1, r2]), conventionsDigest(), "ffffffffffffffff").some((p) => /PILOT_DIGEST is ffffffffffffffff/.test(p)), "no pin while the registered pilot digest is not the record's items");
  assert(pilotProblems(rec([r2])).some((p) => /round 2 is listed 1th/.test(p)), "rounds out of order are refused");
  assert(pilotProblems(rec([r1, roundOf(2, 505, true)])).some((p) => /drawn twice/.test(p)), "an item in two rounds is refused");
  assert(pilotProblems(rec([{ ...r1, kappa_level: 0.9 }])).some((p) => /recorded κ or gate/.test(p)) && pilotProblems(rec([{ ...r1, passes: true }])).some((p) => /recorded κ or gate/.test(p)), "a recorded κ or gate its labels don't give is refused");
  const problemsOf = (x: PilotFixture) => { try { return pilotProblems(x); } catch { return ["threw"]; } };
  assert(problemsOf(rec([{ ...r1, items: {} }])).some((p) => /not its strata's/.test(p)), "a round whose labels are not its strata's is refused");
  assert(nextRound(null, 1, conventionsDigest(), null) === null && String(nextRound(null, 2, conventionsDigest(), null)).includes("next pilot round is 1"), "the first round is 1, and no other");
  assert(nextRound(rec([r1]), 2, conventionsDigest(), null) === null, "after a failed round the next is taken under amended conventions");
  assert(String(nextRound(rec([r1]), 2, before, null)).includes("failed under these conventions: amend them before round 2"), "after a failed round none is taken under the same conventions");
  const unamended = rec([r1, roundOf(2, 600, true, before)]);
  assert(pilotProblems(unamended).some((p) => /round 2: drawn under the conventions round 1 failed under/.test(p))
      && pinProblems(unamended, before, digestOf(unamended)).length > 0, "a record whose round follows a failure under the same conventions is refused, and allows no pin");
  assert(String(nextRound(rec([r2]), 2, conventionsDigest(), null)).includes("passed under these conventions") && nextRound(rec([r2]), 2, "0".repeat(16), null) === null,
    "after a passing round only amended conventions open another");
  const c2 = "2".repeat(16), cycled = rec([r1, roundOf(2, 700, false, c2)]);
  assert(String(nextRound(cycled, 3, before, null)).includes("round 1 failed under these conventions") && nextRound(cycled, 3, conventionsDigest(), null) === null,
    "conventions that failed in any earlier round, not only the last, open no round");
  assert(pilotProblems(rec([r1, roundOf(2, 700, false, c2), roundOf(3, 800, true, before)])).some((p) => /round 3: drawn under the conventions round 1 failed under/.test(p)),
    "a record returning to conventions that failed two rounds back is refused");
  assert(String(nextRound(null, 1, conventionsDigest(), "abc")).includes("pinned"), "the pilot closes at the pin");
  const pl = pilotLines(r1, ids10(500));
  assert(pl[0].startsWith("pilot round 1: κ level") && /gate fails/.test(pl[1]) && pl.filter((l) => l.startsWith("  item")).length === 8 && pl.includes("  item 001 (10000000): gold none | -; second - | -"),
    "a failed round's report names each split by number, id and labels");
  assert(pilotLines(r2, ids10(600)).includes("the raters agree on every item") && /gate holds/.test(pilotLines(r2, ids10(600))[1]), "a passing round's report says so");

  // The pilot gate, exactly.
  const exact = pilotGate(G("-012222111"), G("-012222000"));
  assert(exact.level === 0.6 && exact.passes, "κ of exactly 0.6 (0.45 over 0.75) passes the gate: the comparison is in integers");
  const [ga, sb] = [G("21211----1"), G("2-111121-1")];
  const forward = pilotGate(ga, sb), backward = pilotGate([...ga].reverse(), [...sb].reverse());
  assert(forward.level === backward.level && forward.due === backward.due, "κ reads the same in any order of items");
  const order = ids10(900).map((x, i) => ({ id: x, stratum: (i % 2 ? "call" : "other") as "call" | "other" }));
  const goldO = new Map(order.map((x, i) => [x.id, ga[i]])), secondO = new Map(order.map((x, i) => [x.id, sb[i]]));
  assert(pilotProblems({ generated: "g", note: "n", rounds: [pilotRound(1, order, goldO, secondO, conventionsDigest())] }).length === 0,
    "a round frozen in the sheet's order reads sound in its strata's order");

  // Drawn rounds, abandoned rounds, and the freeze.
  const pk = (from: number) => ids10(from).map((x, i) => ({ id: x, stratum: (i < 5 ? "call" : "other") as "call" | "other" }));
  const cur = conventionsDigest(), old = "3".repeat(16);
  const dr1 = drawnRound(1, pk(1100), cur, "5c0000000000", "m@x t=0 r={}");
  assert(!frozen(dr1) && dr1.items === undefined && dr1.strata.call.length === 5 && fromDigits(dr1.infer_model ?? []) === digest16("m@x t=0 r={}"), "a drawn round is recorded unlabelled, with its run's source and model digest");
  assert(pilotProblems(rec([dr1])).length === 0 && pinProblems(rec([dr1]), cur, digestOf(rec([dr1]))).some((p) => /round 1 is drawn and not frozen/.test(p)), "a drawn round is sound, and no pin follows until it is frozen");
  assert(String(nextRound(rec([dr1]), 2, cur, null)).includes("round 1 is drawn and not frozen") && freezeRound(rec([dr1]), 1, cur, null) === null, "an open round is frozen, not drawn past");
  assert(String(freezeRound(rec([dr1]), 2, cur, null)).includes("no such round is drawn (the last drawn is 1)"), "only the round last drawn is frozen");
  const abandonedThenNew = rec([drawnRound(1, pk(1100), old), drawnRound(2, pk(1200), cur)]);
  assert(String(freezeRound(rec([drawnRound(1, pk(1100), old)]), 1, cur, null)).includes("it is abandoned; draw round 2") && nextRound(rec([drawnRound(1, pk(1100), old)]), 2, cur, null) === null,
    "a round drawn under conventions amended since is abandoned: the next is drawn, not it frozen");
  assert(String(nextRound(abandonedThenNew, 3, old, null)).includes("round 1 was abandoned under these conventions") && barredConventions(abandonedThenNew, cur).get(old) === 1 && !barredConventions(abandonedThenNew, cur).has(cur),
    "an abandoned round's conventions are barred; the open round's are not");
  assert(pilotProblems(rec([drawnRound(1, pk(1100), old), drawnRound(2, pk(1200), old)])).some((p) => /round 2: drawn under the conventions round 1 was abandoned under/.test(p)), "a record drawing again under abandoned conventions is refused");
  assert(pilotIds(abandonedThenNew).length === 20, "an abandoned round's items stay out of every later draw");
  assert(String(freezeRound(rec([r2]), 2, cur, null)).includes("already frozen") && String(freezeRound(null, 1, cur, null)).includes("no such round is drawn") && String(freezeRound(rec([dr1]), 1, cur, "abc")).includes("pinned"),
    "a frozen round, an undrawn one, or one after the pin is not frozen");
  assert(sameDraw(dr1, pk(1100)) && !sameDraw(dr1, pk(1101)), "the freeze checks the run's draw is the one recorded when it was drawn");
  assert(modelOf({ metadataModel: "q", chat: { base: "http://h/v1" }, metadataTemperature: 0, metadataReasoning: { reasoning_effort: "high" } }) === `q@http://h/v1 t=0 r={"reasoning_effort":"high"}`,
    "a run's model names its reasoning setting too");
  let empty = "";
  try { populationOf(M4226, [], new Set()); } catch (e) { empty = String(e); }
  assert(/the population is empty \(0 lines read\)/.test(empty), "an empty population is refused");
  const line1 = { ...rl(1), infer_hash: "5c0000000000", model: "m@x t=0 r={\"reasoning_effort\":\"none\"}", text_digest: "t" };
  const passRound = pilotRound(1, pk(1300), new Map(ids10(1300).map((x) => [x, L([])])), new Map(ids10(1300).map((x) => [x, L([])])), cur, "5c0000000000", line1.model, runDigest([line1]));
  const pv = pinValues(src2, rec([passRound]), [line1], cur, "c".repeat(16));
  const pasted = src2.replace("export const PILOT_DIGEST: string | null = null;", `export const PILOT_DIGEST: string | null = "${pv.pilotDigest}";`)
    .replace("export const PINNED_RUN: { source: string; model: string; digest: string; behaviour: string } | null = null;", pinnedRunLine(pv.pinned!));
  const expected = registrationHashV2(pasted);
  assert(pv.pinned?.behaviour === "c".repeat(16) && pinValues(src2, rec([passRound]), [line1], cur, null).problems.some((p) => /its behaviour is unknown/.test(p))
      && pinValues(src2, rec([passRound]), [line1], cur, null).registered === null, "--pin-values pins the run's behaviour, and pins nothing without it");
  assert(pinnedRunLine({ source: "s", model: 'a"b', digest: "d", behaviour: "e" }) === 'export const PINNED_RUN: { source: string; model: string; digest: string; behaviour: string } | null = { source: "s", model: "a\\"b", digest: "d", behaviour: "e" };',
    "the PINNED_RUN line escapes the model string's quotes, as a pasted line must");
  assert(REGISTERED_V2 !== null || (pv.problems.length === 0 && pv.pilotDigest === digestOf(rec([passRound])) && pv.registered === expected && pv.registered !== registrationHashV2()),
    "--pin-values gives the pilot digest, the pinned run and the registration they make");
  assert(pinValues(src2, rec([passRound]), [{ ...line1, infer_hash: "0e0000000000" }], cur, "c".repeat(16)).problems.some((p) => /not the pinned 0e0000000000/.test(p))
      && pinValues(src2, rec([passRound]), [{ ...line1, text_digest: "other" }], cur, "c".repeat(16)).problems.some((p) => /another run than the pinned/.test(p)),
    "--pin-values refuses a run other than the one the pilot was drawn from");
  assert(pinValues(src2, rec([dr1]), [line1], cur, "c".repeat(16)).registered === null && pinValues(src2, rec([passRound]), [{ ...rl(1) }], cur, "c".repeat(16)).problems.some((p) => /records no source or model/.test(p)),
    "--pin-values gives no registration while the pin would be refused");


  // The run bound from round 1, and run lines that name their measurement.
  const boundRec = rec([drawnRound(1, pk(1400), conventionsDigest(), "src000000000", "m@x t=0", runDigest(runA))]);
  assert(boundRunProblems(runA, boundRec).length === 0 && /not .*, the run pilot round 1 was drawn from/.test(boundRunProblems(runB, boundRec)[0] ?? ""), "once a round is drawn, the run is bound to it");
  assert(pilotProblems(rec([drawnRound(1, pk(1400), "4".repeat(16), "s", "m", runDigest(runA)), drawnRound(2, pk(1500), conventionsDigest(), "s", "m", runDigest(runB))])).some((p) => /round 2: drawn from another run than round 1's/.test(p)),
    "every round is drawn from one run");
  assert(runLineOf(textAt, null, 5, "m", "h", "0/1", "smd-4226").measure === "smd-4226" && runLineOf(textAt, null, 5, "m", "h").measure === "smd-3670"
      && checkRunLines([{ ...sl(1, "0/1"), measure: "smd-3670" }], null, true).some((p) => /1 lines were run for smd-3670, not SMD-4226/.test(p)), "run lines name their measurement, and SMD-4226 reads only its own");

  // The pilot and main sheets: v2's conventions, the pilot's items left out of the draw, blind.
  const big = Array.from({ length: 300 }, (_, i) => ({ ...rl(i), shard: "0/1", call: i % 3 === 0 ? C(2) : C(null), level_phrase: i % 3 === 0 ? "QQLEVELPHRASE" : null }));
  const bigPop = big.map((r) => ({ id: r.id, at: r.at, writer: "w", text: `text of ${r.id}` }));
  const p1 = pilotSheet(big, bigPop, 1, new Set()), p2 = pilotSheet(big, bigPop, 2, new Set(p1.picked.map((x) => x.id)));
  assert(p1.picked.length === 10 && p1.picked.filter((x) => x.stratum === "call").length === 5 && JSON.stringify(p1.picked) === JSON.stringify(drawSample(big, pilotDraw(1)).picked),
    "a pilot round draws 5 calls and 5 others by its round's seed");
  assert(!p2.picked.some((x) => p1.picked.some((y) => y.id === x.id)), "a later round leaves out the earlier rounds' items");
  const small = big.filter((l) => isCall(l.call)).slice(0, 6).concat(big.filter((l) => !isCall(l.call)).slice(0, 6));
  const s1 = pilotSheet(small, bigPop, 1, new Set()), s2 = pilotSheet(small, bigPop, 2, new Set(s1.picked.map((x) => x.id)));
  assert(s2.picked.length === 2 && !s2.picked.some((x) => s1.picked.some((y) => y.id === x.id)) && s2.short.join() === "calls: 1 of 5,others: 1 of 5",
    "a round over too few left takes what the earlier rounds did not, and says it is short");
  assert(JSON.stringify(pilotSheet(big, bigPop, 2, new Set()).picked) !== JSON.stringify(p1.picked), "each round draws by its own seed");
  assert(pilotDraw(1).seed === pilotSeed(1) && pilotSeed(1) === "smd-4226-pr2-pilot:1", "a round's seed is its number alone: no wording of the conventions chooses its items");
  assert(p1.sheet.includes("# SMD-4226 PR 2 pilot, round 1: the labelling sheet") && p1.sheet.includes(CONVENTIONS_V2[1]) && !/QQLEVELPHRASE/.test(p1.sheet), "the pilot sheet carries v2's conventions, blind");
  assert(conventionsIn(p1.sheet) === conventionsDigest() && conventionsIn(renderAnswers([id(1)], "t", pilotSheetFor(1).stamp)) === conventionsDigest()
      && conventionsIn(drawSheet(big, bigPop).sheet) === null && !renderAnswers([id(1)]).includes("conventions:"), "SMD-4226's sheets and reply files name their conventions; SMD-3670's are as they were");
  const pilotSet = new Set([...p1.picked, ...p2.picked].map((x) => x.id));
  const main = drawSheet(big, bigPop, M4226, pilotSet);
  assert(main.picked.length === 120 && !main.picked.some((x) => pilotSet.has(x.id)) && main.sheet.includes("# SMD-4226 PR 2: the labelling sheet") && main.sheet.includes(CONVENTIONS_V2[6]),
    "SMD-4226's draw takes 60 and 60 by its own seed and conventions, leaving the pilot's items out");
  assert(JSON.stringify(main.picked) === JSON.stringify(drawSample(big.filter((l) => !pilotSet.has(l.id)), M4226.draw).picked), "the main draw is SMD-4226's over the run less the pilot");
  const succ = big.map((l, i) => (i === 3 ? { ...l, ancestors: [p1.picked[0].id] } : l));
  const withSucc = drawSheet(succ, bigPop, M4226, new Set(p1.picked.map((x) => x.id)));
  assert(!withSucc.picked.some((x) => x.id === succ[3].id), "a pilot item's successor is left out of the main draw");
  assert(conventionsIn(main.sheet) === conventionsDigest(), "SMD-4226's main sheet names its conventions too");
  assert(JSON.stringify(drawSheet(big, bigPop).picked) === JSON.stringify(drawSample(big).picked), "SMD-3670's draw is unchanged");
  assert(renderAnswers([id(1)], "SMD-4226 PR 2").startsWith("# SMD-4226 PR 2 replies") && renderAnswers([id(1)]).startsWith("# SMD-3670 PR 2 replies"), "the reply file names its measurement");

  // SMD-4226's report: the bounded due line, and its verdict only at its own pin.
  const fx2Items = items({ level: [16, 20], due: [9, 10], others: [3, 30] }).map((it, i) =>
    it.call.due !== null && i % 2 === 0 && it.gold.dues.length ? { ...it, gold: L(it.gold.levels, [...it.gold.dues, 7, 8].sort((a, b) => a - b)) } : it);
  const fx2 = toFixture(fx2Items, { generated: "g", note: "n", promptVersion: INFER_PROMPT_VERSION, population: { calls: 1, others: 1 }, registration: "0123456789abcdef" });
  const r4226 = reportLines(fx2, undefined, M4226);
  const boundedRow = r4226.find((l) => l.includes("matching a label of at most 2 days"));
  const listed = fx2Items.filter((i) => i.call.due !== null && dueRead(i.call, i.gold) && i.gold.dues.length > 2).length;
  assert(boundedRow !== undefined && boundedRow.includes(`(${9 - listed} of 10)`) && listed > 0 && r4226.some((l) => l.startsWith("due precision    0.900 (9 of 10)")),
    "the bounded line drops a match on a list of 3 days, which the bar's line still counts");
  assert(r4226.at(-1) === `no verdict: the fixture was labelled under registration 0123456789abcdef; this file's is ${registrationHashV2()}, the pinned one ${REGISTERED_V2 ?? "not yet made"}`,
    "no verdict for a fixture labelled under another registration, before SMD-4226's pin or after it");
  assert(reportLines(fx2, undefined, { ...M4226, registered: null, hash: () => "0123456789abcdef" }).at(-1)!.endsWith("the pinned one not yet made"), "no verdict before any pin, even at the fixture's own registration");
  const pinnedM = { ...M4226, registered: "0123456789abcdef", hash: () => "0123456789abcdef" };
  const abc = "abcabcabcabc";
  const fx2s = { ...fx2, infer_source: toDigits(abc) };
  const beh = "d".repeat(16), runPin = { source: abc, model: "m", digest: "0".repeat(16), behaviour: beh };
  assert(reportLines(fx2s, undefined, pinnedM, beh, registrationHash(), runPin).at(-1)!.startsWith("verdict: ") && !reportLines(fx2).some((l) => l.includes("at most 2 days")), "a verdict at SMD-4226's own pin; SMD-3670's report has no bounded line");
  assert(reportLines(fx2s, undefined, pinnedM, "e".repeat(16), registrationHash(), runPin).at(-1)!.startsWith(`verdict on an inference that behaved as ${beh}; this tree's behaves as ${"e".repeat(16)}, so it gates nothing`),
    "SMD-4226's verdict gates nothing once the tree's inference behaves otherwise than the pinned run's: a request or a reading moved");
  assert(reportLines(fx2, undefined, pinnedM, beh, registrationHash(), runPin).at(-1)!.startsWith("verdict on inference source unrecorded, not the pinned run's")
      && reportLines(fx2s, undefined, pinnedM, beh, registrationHash(), { ...runPin, source: "def000000000" }).at(-1)!.includes("gates nothing")
      && reportLines(fx2s, undefined, pinnedM, beh, registrationHash(), null).at(-1)!.includes("the pinned run's unset, so it gates nothing"),
    "nor for a fixture of another run than the pinned one, or none recorded, or with no run pinned");
  assert(reportLines(fx2s, undefined, pinnedM, abc, "ffffffffffffffff").at(-1)!.startsWith("no verdict: SMD-3670's registered section (its score, verdict and bar, which this measurement borrows) is ffffffffffffffff"),
    "no SMD-4226 verdict while the score, verdict and bar it borrows have moved");
  assert(reportLines(fx2s, undefined, M3670, "def000000000", "ffffffffffffffff").at(-1)!.startsWith("no verdict: the fixture was labelled under registration 0123456789abcdef"), "SMD-3670's report reads no inference source");
  assert(toFixture(fx2Items, { generated: "g", note: "n", promptVersion: 2, population: { calls: 1, others: 1 }, inferSource: "0a0a0a0a0a0a" }).infer_source?.length === 12
      && !("infer_source" in fx), "a fixture records its inference source only when given one (SMD-3670's has none)");
  assert(!reportLines(fx2, undefined, M3670).at(-1)!.startsWith("verdict"), "SMD-4226's fixture gets no verdict under SMD-3670's registration");

  // The committed fixture, once there is one.
  if (existsSync(FIXTURE)) {
    const f = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;
    const { items: got, problems } = fromFixture(f);
    assert(problems.length === 0, `the committed fixture is sound (${problems.join("; ")})`);
    assert(got.length === DRAW.calls + DRAW.others || f.population.calls < DRAW.calls, "the committed fixture holds the whole draw");
    assert(got.every((i) => i.second !== null), "every committed item carries the second rater's label");
    assert(f.registration.map((x) => x.toString(16)).join("") === REGISTERED, "the committed fixture was labelled under the pinned registration");
    assert(f.prompt_version === MEASURED_PROMPT_VERSION, "the committed fixture is SMD-3670's measurement of prompt v1");
    assert(reportLines(f).at(-1)!.startsWith(INFER_PROMPT_VERSION === MEASURED_PROMPT_VERSION ? "verdict: FAILS" : `verdict on prompt v${MEASURED_PROMPT_VERSION}, not the shipped v${INFER_PROMPT_VERSION}, so it gates nothing: FAILS`),
      "the committed fixture's verdict reads as recorded, and gates nothing once the shipped prompt has moved on");
  }
  // SMD-4226's committed pilot record and fixture, once there are.
  const pilotRec = readPilot();
  if (pilotRec) assert(pilotProblems(pilotRec).length === 0 && pilotRec.rounds.every((r) => r.strata.call.length + r.strata.other.length <= PILOT.calls + PILOT.others),
    `the committed pilot record is sound (${pilotProblems(pilotRec).join("; ")})`);
  if (existsSync(FIXTURE_V2)) {
    const f = JSON.parse(readFileSync(FIXTURE_V2, "utf8")) as Fixture;
    const { items: got, problems } = fromFixture(f);
    assert(problems.length === 0, `SMD-4226's committed fixture is sound (${problems.join("; ")})`);
    assert(got.length === Math.min(f.population.calls, DRAW_V2.calls) + Math.min(f.population.others, DRAW_V2.others), "SMD-4226's committed fixture holds the whole draw, a short stratum whole");
    assert(f.infer_source?.length === 12, "SMD-4226's fixture records the inference source it measured");
    assert(got.every((i) => i.second !== null), "every SMD-4226 item carries the second rater's label");
    assert(REGISTERED_V2 !== null && fromDigits(f.registration) === REGISTERED_V2, "SMD-4226's fixture was labelled under its pinned registration");
    assert(f.prompt_version === MEASURED_PROMPT_VERSION_V2, "SMD-4226's fixture measures prompt v2");
    assert(!got.some((i) => seen.has(i.id) || pilotIds(pilotRec).includes(i.id)), "no item SMD-4226 drew was read before: not seen, not piloted");
  }
  report();
}

// ── Main ──────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const m = measure();
  const repliesOf = (sheet: string) => flag("answers") ?? sheet.replace(/(\.md)?$/, ".replies.txt");
  const roundOf = (): number => {
    const r = Number(flag("round"));
    if (!Number.isInteger(r) || r < 1) throw new Error("--round <n>: the pilot round, from 1");
    return r;
  };
  if (args.includes("--self-check")) selfCheck();
  else if (args.includes("--print-sql")) console.log(m.sql.replace(/\s+/g, " "));
  else if (flag("run")) await run(flag("run")!, m);
  else if (flag("draw")) {
    if (!flag("sheet")) throw new Error("--draw <run.jsonl> needs --sheet <sheet.md> [--answers <replies.txt>]");
    await draw(flag("draw")!, flag("sheet")!, repliesOf(flag("sheet")!), m);
  } else if (flag("pilot")) {
    if (m.key !== "smd-4226" || !flag("sheet")) throw new Error("--measure smd-4226 --pilot <run.jsonl> --round <n> --sheet <sheet.md> [--answers <replies.txt>]");
    await pilot(flag("pilot")!, roundOf(), flag("sheet")!, repliesOf(flag("sheet")!));
  } else if (flag("pilot-freeze")) {
    const i = args.indexOf("--pilot-freeze"), [r, g, s] = args.slice(i + 1, i + 4);
    if (m.key !== "smd-4226" || !r || !g || !s || !flag("note")) throw new Error("--measure smd-4226 --pilot-freeze <run.jsonl> <gold> <second> --round <n> --note \"<who labelled, when>\"");
    pilotFreeze(r, roundOf(), g, s, flag("note")!);
  } else if (flag("pin-values")) {
    if (m.key !== "smd-4226") throw new Error("--measure smd-4226 --pin-values <run.jsonl>");
    if (borrowedProblem()) throw new Error(borrowedProblem()!);
    const lines = measuredLines(M4226, flag("pin-values")!, null);
    const behaviour = lines[0]?.infer_hash ? await behaviourAtSource(lines[0].infer_hash) : null;
    const v = pinValues(readFileSync(join(HERE, "inferred-priority-v2.ts"), "utf8"), readPilot(), lines, conventionsDigest(), behaviour);
    console.log(`the run's inference (source ${lines[0]?.infer_hash}) behaves as ${behaviour}; this tree's as ${treeBehaviour()}`);
    if (v.problems.length) throw new Error(v.problems.join("\n"));
    console.log("in inferred-priority-v2.ts, the two lines that read null:");
    console.log(pilotDigestLine(v.pilotDigest));
    console.log(pinnedRunLine(v.pinned!));
    console.log("in eval-inferred-priority.ts:");
    console.log(`export const REGISTERED_V2: string | null = ${JSON.stringify(v.registered)};`);
  } else if (flag("dev")) {
    const f = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;
    const lines = runLines(outsideRepo(flag("dev")!, "the run file"), Object.keys(f.items).map((id) => ({ id })));
    for (const l of devLines(f, lines)) console.log(l);
  } else if (flag("freeze")) {
    const i = args.indexOf("--freeze"), [r, g, s] = args.slice(i + 1, i + 4);
    if (!r || !g || !s || !flag("note")) throw new Error("--freeze <run.jsonl> <gold> <second> --note \"<who labelled, when>\" (each a filled sheet or reply file)");
    freeze(r, g, s, flag("note")!, m);
  } else {
    // Each measurement's report: SMD-3670's, then SMD-4226's once frozen; or the one --measure names.
    const shown = flag("measure") ? [m] : [M3670, M4226].filter((x) => x === M3670 || existsSync(x.fixture));
    for (const x of shown) {
      if (!existsSync(x.fixture)) throw new Error(`no ${x.key} fixture yet (${relative(REPO, x.fixture)}): --run, --draw, label, --freeze`);
      if (shown.length > 1) console.log(`── ${x.sheet.title} ──`);
      for (const l of reportLines(JSON.parse(readFileSync(x.fixture, "utf8")) as Fixture, undefined, x)) console.log(l);
    }
  }
}
