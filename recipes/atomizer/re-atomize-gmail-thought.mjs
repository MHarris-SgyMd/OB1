#!/usr/bin/env bun
/**
 * re-atomize-gmail-thought.mjs — split a whole-body Gmail thought into atoms, through the brain's REST core
 * (SMD-2140). For each target:
 *
 *   1. Parse the `[Email from X | ...]` prefix and the body.
 *   2. Atomize the body with the chosen model provider.
 *   3. With two atoms or more, capture each through capture_thought: the prefix tagged `atom N of M`, the old
 *      thought's metadata with the atom's place in `gmail`, trust `ingested` (an atom is the email's own words), and
 *      a client_key derived from the old thought's id and the atom's index (atomKey).
 *   4. Record each atom's correspondents (record_thought_mentions, source `gmail-header`).
 *   5. Delete the old thought through delete_thought, which audits it under this key; its mentions go with it.
 *
 * What changed from the PostgREST script: an atom is captured now, so it carries the time of the run, not the email's
 * (the email's date stays in its metadata); and there are no reply edges to move (`thought_edges` is a table neither
 * brain has; the reply structure stays in the Gmail metadata, decided 2026-10-26).
 *
 * A run is not one transaction. A re-run after a stop: a capture whose client_key a thought already keeps returns that
 * thought and writes nothing, so the atoms already captured are found again and the delete runs at the end. If the
 * model cuts the body into fewer atoms the second time, the surplus atoms of the first stay: each keeps its key
 * (atomKey of the old id and its index), which delete_thought takes as an id. A cited thought's delete is refused (the core's citation rule) and said, the atoms
 * kept: pass delete_thought's detach_citations yourself once you have looked.
 *
 * Usage (Bun):
 *   bun re-atomize-gmail-thought.mjs --id=<thought id> --dry-run
 *   bun re-atomize-gmail-thought.mjs --id=<thought id>
 *   bun re-atomize-gmail-thought.mjs --all [--limit=5] [--min-words=300]
 *
 * Env (from .env.local beside this script, or the process's):
 *   BRAIN_URL           required: the brain's REST core (http://127.0.0.1:8000/api through the stack's proxy route)
 *   BRAIN_KEY           required: a key of write scope (capture, delete and mentions)
 *   OPENROUTER_API_KEY  required for --provider openrouter (the default)
 *   ANTHROPIC_API_KEY   required for --provider anthropic
 *   SELF_EMAILS         optional comma list of your own addresses, left out of each atom's correspondents
 */

import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atomizeText } from "../_shared/atomize-text.mjs";
import { brainFromEnv, gmailOf, thoughts, value } from "./lib/brain.mjs";
import { correspondentMentions, loadEnv, recordCorrespondents, selfEmailsOf } from "./lib/entity-resolver.mjs";

/**
 * An atom's client_key: a UUID, as the core requires, derived from the old thought's id and the atom's index — the
 * SHA-1 of `re-atomize:<old id>#<index>` shaped as a version-5 UUID — so a re-run asks for the same key.
 */
export function atomKey(oldId, index) {
  const h = createHash("sha1").update(`re-atomize:${oldId}#${index}`).digest("hex");
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * The content format gmail-smart-pull writes: `[Email from <FROM> to <TO> | Subject: <SUBJ> | <ISO_DATE>] <body>`. The
 * prefix ends at its date's segment, so a subject holding a `]` stays in it (SMD-2140: the PostgREST script ended it at
 * the first `]`, and two mails whose subjects broke at the same place gave the same atoms); a prefix with no date ends
 * at its first `]`, as it did.
 */
export function parsePrefixAndBody(content) {
  const text = content ?? "";
  const m = /^(\[Email[\s\S]*?\|\s*\d{4}-\d{2}-\d{2}[^\]|]*(?:\|[^\]|]*)?\])\s*([\s\S]*)$/.exec(text) ?? /^(\[Email[^\]]*\])\s*([\s\S]*)$/.exec(text);
  return m ? { prefix: m[1], body: m[2] } : { prefix: "", body: text };
}

const prefixWithAtomTag = (prefix, index, count) => prefix.replace(/\]$/, ` | atom ${index + 1} of ${count}]`);
const words = (s) => (s || "").split(/\s+/).filter(Boolean).length;
/** A whole-body Gmail record: no atom place in its metadata. */
const wholeBody = (g) => g.atom_count === undefined || g.atom_count === null;

/**
 * The metadata keys capture_thought refuses, the server's own (server-portable/core/writes.ts, RESERVED_META: the
 * extractor's tags, the actor's, `source`, `trust`, `embedding_model`, `evidence`, `client_key`); test-rest-sql holds
 * this list to the core's.
 */
export const RESERVED_META = ["people", "action_items", "dates_mentioned", "topics", "type", "type_raw", "source", "actor_kind", "actor_name", "trust", "embedding_model", "metadata_extraction_failed", "client_key", "evidence"];
/** A metadata key capture takes: 2–40 lower-case letters, digits and underscores, a letter first. */
const META_KEY = /^[a-z][a-z0-9_]{1,39}$/;
/** capture_thought's `source`: lower-case letters, digits and hyphens, 2–40, a letter or digit first. */
const SOURCE = /^[a-z0-9][a-z0-9-]{1,39}$/;

/**
 * What of the old thought's metadata an atom carries: every key capture takes, its `source` as capture's own argument
 * where it fits that rule, and the keys left out, by name (the server's own, which the server writes again, and any
 * key capture's shape refuses, such as a camelCase one).
 */
export function carried(metadata) {
  const kept = {}, dropped = [];
  for (const [k, v] of Object.entries(metadata ?? {})) {
    if (k === "source" || RESERVED_META.includes(k) || !META_KEY.test(k)) dropped.push(k);
    else kept[k] = v;
  }
  const source = typeof metadata?.source === "string" && SOURCE.test(metadata.source) ? metadata.source : undefined;
  return { kept, source, dropped };
}

/** The --all run's cap when --limit is not given: a walk stops after this many targets and says so. */
const DEFAULT_CAP = 1000;

/**
 * The targets: the one thought `id` names (read by fetch), or every whole-body Gmail thought of at least `minWords`
 * words, oldest first, at most `limit` (DEFAULT_CAP when unset).
 */
async function targets(brain, { id, all, limit, minWords }, log) {
  if (id) {
    const t = await value(brain, "fetch", { id });
    return [{ id: t.id, content: t.text, metadata: t.metadata ?? {} }];
  }
  if (!all) return [];
  const cap = limit > 0 ? limit : DEFAULT_CAP;
  const out = [];
  for await (const t of thoughts(brain)) {
    const g = gmailOf(t);
    if (!g || !wholeBody(g)) continue;
    if ((Number(g.word_count) || words(t.content)) < minWords) continue;
    if (out.length >= cap) {
      if (!(limit > 0)) log(`[re-atomize] stopped at the default cap of ${DEFAULT_CAP} targets: more whole-body Gmail thoughts follow; re-run, or pass --limit=N`);
      break;
    }
    out.push(t);
  }
  return out;
}

/** One target re-atomized: its status and, live, the atoms' ids. */
async function processOne(brain, old, { dryRun, minWords, atomize, selfEmails }, log) {
  const say = (msg) => log(`  [${old.id}] ${msg}`);
  const { prefix, body } = parsePrefixAndBody(old.content);
  if (!prefix) { say("no [Email ...] prefix: skipped (it cannot be split safely)"); return { status: "skip_no_prefix" }; }
  const bodyWords = words(body);
  if (bodyWords < minWords) { say(`body of ${bodyWords} words: skipped (under ${minWords})`); return { status: "skip_short" }; }
  let atoms;
  try {
    atoms = await atomize(body);
  } catch (err) {
    say(`atomize failed: ${String(err.message).slice(0, 200)}`);
    return { status: "skip_atomize_failed" };
  }
  if (atoms.length < 2) { say("one atom: skipped (already atomic)"); return { status: "skip_single_atom" }; }
  say(`${atoms.length} atoms`);
  if (dryRun) {
    for (const [i, a] of atoms.slice(0, 4).entries()) say(`  DRY atom ${i + 1}/${atoms.length}: ${a.slice(0, 140)}${a.length > 140 ? "..." : ""}`);
    if (atoms.length > 4) say(`  ...+${atoms.length - 4} more`);
    return { status: "dry_ok", atomCount: atoms.length };
  }

  const oldGmail = gmailOf(old) ?? {};
  const { kept, source, dropped } = carried(old.metadata);
  if (dropped.length) say(`left out of the atoms' metadata (the server's keys, or a shape capture refuses): ${dropped.join(", ")}`);
  const at = new Date().toISOString();
  const ids = [];
  for (const [i, atom] of atoms.entries()) {
    const captured = await value(brain, "capture_thought", {
      content: `${prefixWithAtomTag(prefix, i, atoms.length)} ${atom}`,
      trust: "ingested",
      ...(source ? { source } : {}),
      client_key: atomKey(old.id, i),
      metadata: {
        ...kept,
        gmail: { ...oldGmail, atom_index: i, atom_count: atoms.length, atom_word_count: words(atom) },
        run_id: `re-atomize-${at.slice(0, 10)}`,
        re_atomized_from: old.id,
        re_atomized_at: at,
      },
    });
    ids.push(captured.id);
  }
  say(`captured atoms ${ids.join(", ")}`);

  const { mentions } = correspondentMentions(oldGmail, selfEmails);
  if (mentions.length) {
    for (const id of ids) {
      try {
        await recordCorrespondents(brain, id, mentions);
      } catch (err) {
        say(`  correspondents of ${id} not recorded: ${err.message}`);
      }
    }
  }

  try {
    await value(brain, "delete_thought", { id: old.id });
    say("deleted the whole-body thought");
  } catch (err) {
    say(`not deleted, the atoms kept: ${err.message}`);
    return { status: "partial_delete_failed", atomCount: atoms.length, ids };
  }
  return { status: "ok", atomCount: atoms.length, ids };
}

/**
 * Re-atomize the targets. `atomize` turns a body into atoms (the model provider's, by default; the suites' stub);
 * returns the run's counts.
 */
export async function reAtomize(brain, { id = null, all = false, dryRun = false, limit = 0, minWords = 150, atomize, selfEmails = new Set() }, log = console.log) {
  const list = await targets(brain, { id, all, limit, minWords }, log);
  log(`[re-atomize] ${dryRun ? "DRY-RUN " : ""}targets: ${list.length}`);
  const stats = { ok: 0, dry_ok: 0, skipped: 0, failed: 0 };
  for (const t of list) {
    try {
      const r = await processOne(brain, t, { dryRun, minWords, atomize, selfEmails }, log);
      if (r.status === "ok") stats.ok++;
      else if (r.status === "dry_ok") stats.dry_ok++;
      else if (r.status.startsWith("skip")) stats.skipped++;
      else stats.failed++;
    } catch (err) {
      log(`  [${t.id}] FATAL: ${err.message}`);
      stats.failed++;
    }
  }
  return stats;
}

/** The provider's atomizer with the keys the run needs, refused before any call when a key is missing. */
function providerAtomizer(env, provider) {
  const opts = { timeoutMs: 180_000, minAtoms: 1 };
  if (provider) opts.provider = provider;
  const effective = provider || "openrouter";
  if (effective === "anthropic") {
    opts.anthropicApiKey = env.ANTHROPIC_API_KEY;
    if (!opts.anthropicApiKey) throw new Error("--provider anthropic needs ANTHROPIC_API_KEY in .env.local or the process's env");
  } else if (effective === "openrouter") {
    opts.openrouterApiKey = env.OPENROUTER_API_KEY;
    if (!opts.openrouterApiKey) throw new Error("--provider openrouter (the default) needs OPENROUTER_API_KEY in .env.local or the process's env");
  }
  return (body) => atomizeText(body, opts);
}

function parseArgs(argv) {
  const args = { id: null, all: false, dryRun: false, limit: 0, minWords: 150, provider: null };
  for (const a of argv) {
    if (a.startsWith("--id=")) args.id = a.slice("--id=".length).trim() || null;
    else if (a === "--all") args.all = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a.startsWith("--limit=")) args.limit = parseInt(a.slice("--limit=".length), 10) || 0;
    else if (a.startsWith("--min-words=")) args.minWords = parseInt(a.slice("--min-words=".length), 10) || 150;
    else if (a.startsWith("--provider=")) args.provider = a.slice("--provider=".length);
    else throw new Error(`unknown argument: ${a.slice(0, 40)}`);
  }
  if (!args.id && !args.all) throw new Error("pass --id=<thought id> or --all");
  return args;
}

if (import.meta.main) {
  const env = loadEnv(path.join(path.dirname(fileURLToPath(import.meta.url)), ".env.local"));
  try {
    const args = parseArgs(process.argv.slice(2));
    const brain = brainFromEnv(env);
    const stats = await reAtomize(brain, { ...args, atomize: providerAtomizer(env, args.provider), selfEmails: selfEmailsOf(env) });
    console.log(`\n[re-atomize] done. ok=${stats.ok} dry=${stats.dry_ok} skipped=${stats.skipped} failed=${stats.failed}`);
    if (stats.failed) process.exit(1);
  } catch (err) {
    console.error(`[re-atomize] FATAL: ${err.message}`);
    process.exit(1);
  }
}
