#!/usr/bin/env bun
/**
 * audit-gmail-pipeline.mjs — the Gmail import's quality, read through the brain's REST core (SMD-2140).
 *
 * A Gmail thought is one whose metadata holds a `gmail` object, as gmail-smart-pull's records carry it. The audit reads
 * them, and any thought naming one in `re_atomized_from`, through list_thoughts' `has_metadata` (SMD-5432), a thousand
 * a call (every thought, on a brain that predates it), and computes from the Gmail ones:
 *   A. Scale: Gmail thoughts, atomized against whole-body (the oldest --id would split, those marked kept whole, those
 *      parked), re-atomizations not finished, threads seen, labels.
 *   B. Metadata completeness: thread_id, gmail_id, message_id, from, correspondents, in_reply_to.
 *   C. Entity graph, as recorded: the brain's entities, the correspondents' mentions by role under the source
 *      `gmail-header` (entity_counts), and the Gmail thoughts with no author recorded (one thought_entities call
 *      a Gmail thought, the maintainer's choice of 2026-12-17; SMD-5326 would make it one read).
 *   D. Classification: metadata.type, metadata.importance and metadata.sensitivity_tier.
 *   E. Thread grouping: five threads, with how many Gmail thoughts each holds.
 *   F. Top correspondents: the ten most authoring, by their recorded author mentions (list_entities).
 *   G. Atom samples: the fifteen newest atoms of a split mail.
 *   H. A retrieval probe: the top correspondent's authored thoughts, read back by the entity read.
 *
 * The entity figures count what the brain keeps, not what an importer stated: the core keeps one row per thought and
 * entity, whichever source stated it first and in the first role, so a statement another source already holds is
 * not counted under `gmail-header`, and a person in both To and Cc counts once.
 *
 * Usage (Bun):
 *   bun audit-gmail-pipeline.mjs              # JSON to stdout
 *   bun audit-gmail-pipeline.mjs --md         # markdown report
 *   bun audit-gmail-pipeline.mjs --help
 *
 * Env (from .env.local beside this script, or the process's):
 *   BRAIN_URL   required: the brain's REST core (http://127.0.0.1:8000/api, opened by compose.api-public.yaml)
 *   BRAIN_KEY   required: a key of read scope
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { brainFromEnv, gmailOf, ownAtom, thoughts, value, whole, wholeSet } from "./lib/brain.mjs";
import { KEPT_WHOLE, MIN_WORDS, splittableWhole } from "./re-atomize-gmail-thought.mjs";
import { KEY, loadEnv } from "./lib/entity-resolver.mjs";

const present = (v) => v !== undefined && v !== null && v !== "";
const tally = (counts, k) => { counts[k] = (counts[k] || 0) + 1; };
const words = (s) => (s || "").split(/\s+/).filter(Boolean).length;
/** A Gmail record's atom place: its index and count, numbers or digit strings, or null for a whole-body record. */
const atomOf = (g) => {
  const n = (v) => (typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : null);
  const index = n(g.atom_index), count = n(g.atom_count);
  return index !== null && count !== null ? { index, count } : null;
};

/**
 * Whether a thought's recorded entities hold an author under `source:api:gmail-header`: its pages read until one is
 * found; null for a thought gone since the walk (deleted or re-atomized meanwhile: review pass 1, it ended the audit).
 */
async function hasAuthor(brain, id) {
  let after;
  for (;;) {
    let page;
    try {
      page = await value(brain, "thought_entities", { id, limit: 100, ...(after ? { after } : {}) });
    } catch (err) {
      if (err.code === "NOT_FOUND") return null;
      throw err;
    }
    if ((page.entities ?? []).some((e) => e.role === "author" && e.extractionKey === KEY)) return true;
    if (!page.cursor) return false;
    after = page.cursor;
  }
}

/** The audit, as a report object; `log` takes the progress lines (stderr by default, so stdout stays the report). */
export async function auditGmail(brain, log = (line) => console.error(line)) {
  const report = { generated_at: new Date().toISOString(), sections: {} };

  // One read of the Gmail thoughts, and of any thought naming one in re_atomized_from without a gmail object of its own
  // (a plant parks its mail: README, Partial-failure recovery), each thought once. Each Gmail thought is kept with what
  // the sections read, and the newest atoms' text alone (the Gmail thoughts come first, oldest first, so the last
  // fifteen atoms seen).
  const gmail = [];
  const samples = [];
  const cutFrom = new Map();
  const unknownNamed = new Set();
  let read = 0;
  for await (const t of thoughts(brain, { holding: ["gmail", "re_atomized_from"] }, log)) {
    read++;
    const from = t.metadata?.re_atomized_from;
    // Only the re-atomizer's own atoms (ownAtom), as its walk counts them (review pass 3: another key's plant counted);
    // a thought naming a mail without this tool's key parks the mail, as the re-atomizer does (review pass 4).
    if (typeof from === "string") {
      if (ownAtom(from, t)) cutFrom.set(from, [...(cutFrom.get(from) ?? []), { metadata: { gmail: t.metadata?.gmail } }]);
      else unknownNamed.add(from);
    }
    const g = gmailOf(t);
    if (!g) continue;
    const atom = atomOf(g);
    gmail.push({ id: t.id, created_at: t.created_at, g, meta: t.metadata ?? {}, atom, splits: !atom && (await splittableWhole(brain, t, MIN_WORDS)) });
    if (atom && atom.count > 1) { samples.push({ atom, t }); if (samples.length > 15) samples.shift(); }
    if (read % 10_000 === 0) log(`  read ${read} thoughts, ${gmail.length} gmail`);
  }
  // A whole-body thought atoms were cut from: a re-atomization that stopped. Its whole set captured, a re-run finishes
  // it (unless the thought is cited); an incomplete set needs its atoms deleted first (review pass 2: one figure said
  // "re-run to finish" of both).
  const halfDone = gmail.filter((t) => !t.atom && cutFrom.has(t.id)).map((t) => t.id);
  const wholeCut = halfDone.filter((id) => wholeSet(cutFrom.get(id)));
  const partCut = halfDone.filter((id) => !wholeSet(cutFrom.get(id)));
  const parked = gmail.filter((t) => !t.atom && unknownNamed.has(t.id)).map((t) => t.id);
  // A marked mail counts as kept whole only while no run has atoms of it (review pass 4: it counted twice).
  const keptWhole = gmail.filter((t) => !t.atom && t.meta[KEPT_WHOLE] && !cutFrom.has(t.id) && !unknownNamed.has(t.id)).length;
  // The whole-body mails --id would split at the default --min-words: none with atoms, parked or marked kept whole
  // (review pass 3: the list held mails too short to split).
  const wholeBodyIds = gmail.filter((t) => t.splits && !cutFrom.has(t.id) && !unknownNamed.has(t.id) && !t.meta[KEPT_WHOLE]).map((t) => t.id);

  // ── A. Scale & coverage ──
  const atomized = gmail.filter((t) => t.atom).length;
  const threads = new Map();
  for (const t of gmail) if (present(t.g.thread_id)) threads.set(String(t.g.thread_id), (threads.get(String(t.g.thread_id)) || 0) + 1);
  const labels = {};
  for (const t of gmail) if (Array.isArray(t.g.labels)) for (const l of t.g.labels) tally(labels, String(l));
  report.sections.scale = {
    thoughts_read: read,
    total_gmail_thoughts: gmail.length,
    atomized_thoughts: atomized,
    whole_body_thoughts: gmail.length - atomized,
    whole_body_sample: wholeBodyIds.slice(0, 10),
    kept_whole_marked: keptWhole,
    named_by_unknown_thoughts: parked.length,
    named_by_unknown_thoughts_sample: parked.slice(0, 10),
    re_atomizations_not_finished: halfDone.length,
    re_atomizations_whole_set: wholeCut.length,
    re_atomizations_whole_set_sample: wholeCut.slice(0, 10),
    re_atomizations_incomplete: partCut.length,
    re_atomizations_incomplete_sample: partCut.slice(0, 10),
    unique_thread_ids_seen: threads.size,
    label_counts: labels,
  };

  // ── B. Metadata completeness ──
  const missing = (k) => gmail.filter((t) => !present(t.g[k])).length;
  report.sections.metadata = {
    missing_thread_id: missing("thread_id"),
    missing_gmail_id: missing("gmail_id"),
    missing_message_id: missing("message_id"),
    missing_from_header: missing("from"),
    missing_correspondents_structure: missing("correspondents"),
    has_in_reply_to: gmail.length - missing("in_reply_to"),
  };

  // ── C. Entity graph, as recorded ──
  const all = await value(brain, "entity_counts", {});
  const header = await value(brain, "entity_counts", { extraction_key: KEY });
  const byRole = Object.fromEntries((header.roles ?? []).map((r) => [r.role ?? "plain", r.mentions]));
  const noAuthor = [];
  let checked = 0, gone = 0;
  for (const t of gmail) {
    const has = await hasAuthor(brain, t.id);
    if (has === null) gone++;
    else if (!has) noAuthor.push(t.id);
    if (++checked % 500 === 0) log(`  checked ${checked} of ${gmail.length} gmail thoughts for an author`);
  }
  report.sections.entity_graph = {
    entities_total: all.total?.entities ?? 0,
    entities_person: (all.types ?? []).find((x) => x.type === "person")?.entities ?? 0,
    gmail_header_mentions_total: header.total?.mentions ?? 0,
    gmail_header_mentions_by_role: { author: byRole.author ?? 0, recipient: byRole.recipient ?? 0, cc: byRole.cc ?? 0 },
    gmail_thoughts_missing_author: noAuthor.length,
    gmail_thoughts_missing_author_sample: noAuthor.slice(0, 10),
    gmail_thoughts_gone_since_the_walk: gone,
  };

  // ── D. Classification & sensitivity ──
  const by = (k) => { const c = {}; for (const t of gmail) tally(c, present(t.meta[k]) ? String(t.meta[k]) : "(none)"); return c; };
  report.sections.classification = {
    type_distribution: by("type"),
    importance_distribution: by("importance"),
    sensitivity_tier_distribution: by("sensitivity_tier"),
  };

  // ── E. Thread grouping ──
  report.sections.threads_sample = Object.fromEntries([...threads.keys()].slice(0, 5).map((tid) => {
    const held = gmail.filter((t) => String(t.g.thread_id) === tid);
    return [tid, { msgs_in_db: held.length, sample_ids: held.slice(0, 5).map((t) => t.id) }];
  }));

  // ── F. Top correspondents ──
  const top = await value(brain, "list_entities", { extraction_key: KEY, role: "author", order: "mentions", limit: 10 });
  report.sections.top_correspondents = (top.entities ?? []).map((e) => ({ entity_id: e.id, name: e.name, authored: e.mentions }));

  // ── G. Atom samples ──
  // Each sample's words counted over its whole text, which the walk cuts past a bound (SMD-3251); one gone since keeps
  // what the walk gave.
  report.sections.atom_samples = [];
  for (const { atom, t } of samples.reverse()) {
    const content = ((await whole(brain, t)) ?? t).content ?? "";
    report.sections.atom_samples.push({
      id: t.id,
      atom_index: atom.index,
      atom_count: atom.count,
      content_preview: content.slice(0, 240) + (content.length > 240 ? "..." : ""),
      word_count: words(content),
    });
  }

  // ── H. Retrieval probe ──
  const probes = [];
  const first = report.sections.top_correspondents[0];
  if (first) {
    const read = await value(brain, "entity", { id: first.entity_id, role: "author", extraction_key: KEY, limit: 5, neighbours: 0 });
    probes.push({
      probe: "the top correspondent's authored thoughts, read back by the entity read",
      entity_id: first.entity_id,
      name: first.name,
      expected_count: first.authored,
      found_count: read.total,
      match: read.total === first.authored ? "OK" : "MISMATCH",
      sample_ids: (read.thoughts ?? []).map((t) => t.id),
    });
  }
  report.sections.retrieval_probes = probes;
  return report;
}

/**
 * A value from a mail or another key, as markdown prints it: one line, in a code span, so it carries no markdown of its
 * own (review pass 3: a display name's line breaks forged a section, an address and a body each an image).
 */
const code = (v) => `\`${String(v).replace(/\s+/g, " ").replace(/`/g, "'")}\``;

/** The report as markdown. */
export function markdown(report) {
  const s = report.sections;
  const lines = [`# Gmail ingestion quality audit`, `\nGenerated ${report.generated_at}\n`, `## A. Scale\n`];
  lines.push(`- Thoughts read (those holding a gmail or re_atomized_from key, whatever its value; every thought on a brain before has_metadata): **${s.scale.thoughts_read}**`);
  lines.push(`- Gmail thoughts: **${s.scale.total_gmail_thoughts}**`);
  lines.push(`- Atomized: **${s.scale.atomized_thoughts}**`);
  lines.push(`- Whole-body: **${s.scale.whole_body_thoughts}**`);
  if (s.scale.whole_body_sample.length) lines.push(`  - Whole-body, the oldest --id would split: ${s.scale.whole_body_sample.join(", ")}`);
  if (s.scale.kept_whole_marked) lines.push(`  - Left whole by an earlier model call, marked (--all leaves them out; --retry-kept asks again): **${s.scale.kept_whole_marked}**`);
  if (s.scale.named_by_unknown_thoughts) lines.push(`  - Named in re_atomized_from by thoughts that are not this tool's atoms (an older script's, or another key's), left out (README, Partial-failure recovery): **${s.scale.named_by_unknown_thoughts}** — ${s.scale.named_by_unknown_thoughts_sample.join(", ")}`);
  lines.push(`- Re-atomizations not finished (atoms captured, the whole-body thought still there): **${s.scale.re_atomizations_not_finished}**`);
  if (s.scale.re_atomizations_whole_set) lines.push(`  - Every atom captured — re-run to finish (a cited thought needs detach_citations; README, Partial-failure recovery): **${s.scale.re_atomizations_whole_set}** — ${s.scale.re_atomizations_whole_set_sample.join(", ")}`);
  if (s.scale.re_atomizations_incomplete) lines.push(`  - An incomplete set — delete its atoms, then re-run (README, Partial-failure recovery): **${s.scale.re_atomizations_incomplete}** — ${s.scale.re_atomizations_incomplete_sample.join(", ")}`);
  lines.push(`- Unique thread_ids: **${s.scale.unique_thread_ids_seen}**`);
  lines.push(`- Labels (top 8):`);
  for (const [k, v] of Object.entries(s.scale.label_counts).sort((a, b) => b[1] - a[1]).slice(0, 8)) lines.push(`  - ${code(k)}: ${v}`);
  lines.push(`\n## B. Metadata completeness\n`);
  for (const [k, v] of Object.entries(s.metadata)) lines.push(`- ${k}: **${v}**`);
  lines.push(`\n## C. Entity graph (as recorded)\n`);
  lines.push(`- Entities: **${s.entity_graph.entities_total}** (${s.entity_graph.entities_person} person)`);
  const r = s.entity_graph.gmail_header_mentions_by_role;
  lines.push(`- gmail-header mentions: **${s.entity_graph.gmail_header_mentions_total}** (author ${r.author}, recipient ${r.recipient}, cc ${r.cc})`);
  lines.push(`- Gmail thoughts with no author recorded: **${s.entity_graph.gmail_thoughts_missing_author}**`);
  if (s.entity_graph.gmail_thoughts_missing_author > 0) lines.push(`  - Sample ids: ${s.entity_graph.gmail_thoughts_missing_author_sample.join(", ")}`);
  if (s.entity_graph.gmail_thoughts_gone_since_the_walk > 0) lines.push(`- Gmail thoughts gone between the walk and their check: **${s.entity_graph.gmail_thoughts_gone_since_the_walk}**`);
  lines.push(`\n## D. Classification\n`);
  // Each value as code: a key that may capture sets importance and sensitivity_tier (review pass 4: printed as JSON).
  const tallied = (dist) => Object.entries(dist).map(([k, v]) => `${code(k)}: ${v}`).join(", ");
  lines.push(`- type: ${tallied(s.classification.type_distribution)}`);
  lines.push(`- importance: ${tallied(s.classification.importance_distribution)}`);
  lines.push(`- sensitivity_tier: ${tallied(s.classification.sensitivity_tier_distribution)}`);
  const none = (list) => { if (!list.length) lines.push("- none"); };
  lines.push(`\n## E. Thread grouping (five threads)\n`);
  const threadRows = Object.entries(s.threads_sample);
  for (const [tid, t] of threadRows) lines.push(`- ${code(tid)}: ${t.msgs_in_db} thought(s)`);
  none(threadRows);
  lines.push(`\n## F. Top correspondents\n`);
  for (const t of s.top_correspondents) lines.push(`- ${code(t.name)} → ${t.authored} authored thoughts`);
  none(s.top_correspondents);
  lines.push(`\n## G. Atom samples (up to 15)\n`);
  for (const a of s.atom_samples) lines.push(`- ${a.id} atom ${a.atom_index + 1}/${a.atom_count} (${a.word_count}w): ${code(a.content_preview)}`);
  none(s.atom_samples);
  lines.push(`\n## H. Retrieval probes\n`);
  for (const p of s.retrieval_probes) lines.push(`- ${code(p.probe)}: found ${p.found_count}/${p.expected_count} ${p.match}`);
  none(s.retrieval_probes);
  return lines.join("\n");
}

if (import.meta.main) {
  const env = loadEnv(path.join(path.dirname(fileURLToPath(import.meta.url)), ".env.local"));
  try {
    const args = process.argv.slice(2);
    if (args.includes("--help") || args.includes("-h")) { console.log("bun audit-gmail-pipeline.mjs [--md]\n  --md  markdown in place of JSON\n  Env: BRAIN_URL, BRAIN_KEY (read scope).\n  Exit: 0 the report printed; 1 a fault, no report."); process.exit(0); }
    for (const a of args) if (a !== "--md") throw new Error(`unknown argument: ${a.slice(0, 40)}`);
    const report = await auditGmail(brainFromEnv(env));
    console.log(args.includes("--md") ? markdown(report) : JSON.stringify(report, null, 2));
  } catch (err) {
    console.error(`[audit-gmail] FAILED: ${err.message}`);
    process.exit(1);
  }
}
