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
 * A run is not one transaction. Every run walks the brain once and gathers the atoms earlier runs captured, by the
 * thought each was cut from: a thought whose earlier run captured its whole set and stopped before the delete is
 * finished from those atoms, the model not asked again; one whose run stopped between its captures keeps its
 * whole-body thought and names the atoms to delete before a re-run. A cited thought's delete is refused (the core's
 * citation rule) and said, the atoms kept: pass delete_thought's detach_citations yourself once you have looked.
 *
 * Usage (Bun):
 *   bun re-atomize-gmail-thought.mjs --id=<thought id> --dry-run
 *   bun re-atomize-gmail-thought.mjs --id=<thought id>
 *   bun re-atomize-gmail-thought.mjs --all [--limit=5] [--min-words=300]
 *   bun re-atomize-gmail-thought.mjs --help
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
import { brainFromEnv, gmailOf, notCallable, thoughts, value, wholeSet } from "./lib/brain.mjs";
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
  // The first line, in this order (review pass 2: the date's search ran into the body): the whole line when it ends at
  // a date segment (gmail-smart-pull's form, the body below it; the line's last date, so a subject holding one stays
  // whole); else up to the line's first date segment (the body on the same line); else up to the line's first `]`.
  const m = /^(\[Email[^\n]*\|\s*\d{4}-\d{2}-\d{2}[^\]|\n]*(?:\|[^\]|\n]*)?\])[ \t]*\n\s*([\s\S]*)$/.exec(text)
    ?? /^(\[Email[^\n]*?\|\s*\d{4}-\d{2}-\d{2}[^\]|\n]*(?:\|[^\]|\n]*)?\])\s*([\s\S]*)$/.exec(text)
    ?? /^(\[Email[^\]\n]*\])\s*([\s\S]*)$/.exec(text);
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
/**
 * Keys capture classifies for itself, honouring a caller's valid value over its own (core/writes.ts: `genre`): left out,
 * so each atom is classified on its own text, not the whole mail's (review pass 2).
 */
const CLASSIFIED = ["genre"];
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
  const source = typeof metadata?.source === "string" && SOURCE.test(metadata.source) ? metadata.source : undefined;
  for (const [k, v] of Object.entries(metadata ?? {})) {
    if (k === "source" && source) continue;
    if (k === "source" || RESERVED_META.includes(k) || CLASSIFIED.includes(k) || !META_KEY.test(k)) dropped.push(k);
    else kept[k] = v;
  }
  return { kept, source, dropped };
}

/** The --all run's cap when --limit is not given: a run takes at most this many targets and says when more follow. */
const DEFAULT_CAP = 1000;

/** A target that can be split: an `[Email …]` prefix and a body of at least `minWords` words. */
const splittable = (t, minWords) => {
  const { prefix, body } = parsePrefixAndBody(t.content);
  return Boolean(prefix) && words(body) >= minWords;
};

/**
 * The targets and the atoms earlier runs captured. One walk of every thought, whichever the mode: it gathers each
 * atom by the thought it was cut from (`metadata.re_atomized_from`), so a thought whose earlier run stopped before its
 * delete is finished from those atoms, not asked of the model again (review pass 1: a re-run mixed two answers). With
 * --id the one thought, read by fetch, must be a whole-body Gmail thought. With --all the choice is made after the
 * walk, when every earlier atom is known (an atom comes after the thought it was cut from), over the whole-body Gmail
 * thoughts, oldest first: one with an earlier whole set is finished, with no model call, so it takes no place in the
 * cap; one with an incomplete set is named and left out, so it does not hold a place on every run (review pass 2); of
 * the rest, those with a prefix and at least `minWords` words in the body, at most `limit` (DEFAULT_CAP when unset).
 * A thought skipped for its words takes no place in the cap (review pass 1: a thousand short ones held it).
 */
async function targets(brain, { id, all, limit, minWords }, log) {
  const atomsOf = new Map();
  const list = [];
  if (!id && !all) return { list, atomsOf };
  const wholeBodied = [];
  let named = null;
  if (id) {
    const t = await value(brain, "fetch", { id });
    // fetch gives the thought's times inside its metadata: not the thought's own keys, so no atom carries them (review pass 1).
    const { created_at: _c, updated_at: _u, ...metadata } = t.metadata ?? {};
    named = { id: t.id, content: t.text, metadata };
    const g = gmailOf(named);
    if (!g) { log(`  [${t.id}] not a Gmail thought (no gmail object in its metadata): skipped`); return { list, atomsOf }; }
    if (!wholeBody(g)) { log(`  [${t.id}] an atom already (atom ${Number(g.atom_index) + 1} of ${g.atom_count}): skipped`); return { list, atomsOf }; }
  }
  for await (const t of thoughts(brain)) {
    const from = t.metadata?.re_atomized_from;
    if (typeof from === "string") atomsOf.set(from, [...(atomsOf.get(from) ?? []), t]);
    if (named) continue;
    const g = gmailOf(t);
    if (g && wholeBody(g)) wholeBodied.push(t);
  }
  if (named) { list.push(named); return { list, atomsOf }; }
  const cap = limit > 0 ? limit : DEFAULT_CAP;
  const stuck = [];
  let fresh = 0, more = 0;
  for (const t of wholeBodied) {
    const earlier = atomsOf.get(t.id);
    if (earlier?.length) { if (wholeSet(earlier)) list.push(t); else stuck.push(t.id); continue; }
    if (!splittable(t, minWords)) continue;
    if (fresh < cap) { fresh++; list.push(t); } else more++;
  }
  if (stuck.length) log(`[re-atomize] ${stuck.length} thought(s) an earlier run stopped inside, an incomplete set of atoms standing, left out: ${stuck.slice(0, 20).join(", ")}${stuck.length > 20 ? ", ..." : ""}; run --id=<id> on one to see its atoms, delete them (README, Partial-failure recovery), then re-run`);
  if (more) log(`[re-atomize] ${more} more whole-body Gmail thought(s) follow past the cap of ${cap}: re-run${limit > 0 ? "" : ", or pass --limit=N"}`);
  return { list, atomsOf };
}

/** The operations a live run calls: the key is asked for them before the walk. */
const WRITES = ["capture_thought", "record_thought_mentions", "delete_thought"];

/** A refusal that ends the run rather than one target: the key may not write (every target would be refused alike). */
const fatal = (err) => err?.status === 403;

/** Record each atom's correspondents; the atoms whose set could not be recorded. */
async function recordAll(brain, ids, gmail, selfEmails, say) {
  const { mentions } = correspondentMentions(gmail, selfEmails);
  const missed = [];
  if (!mentions.length) return missed;
  for (const id of ids) {
    try {
      await recordCorrespondents(brain, id, mentions);
    } catch (err) {
      if (fatal(err)) throw err;
      missed.push(id);
      say(`  correspondents of ${id} not recorded: ${err.message}`);
    }
  }
  return missed;
}

/** Delete the whole-body thought, its atoms standing; the status the target ends with. */
async function finish(brain, old, ids, missed, say) {
  try {
    await value(brain, "delete_thought", { id: old.id });
    say("deleted the whole-body thought");
  } catch (err) {
    if (fatal(err)) throw err;
    // Gone already: another run finished it meanwhile, its atoms the set (review pass 2: said a failure).
    if (err.code === "NOT_FOUND") say("the whole-body thought was deleted already (another run finished it)");
    else {
      say(`not deleted, the atoms kept: ${err.message}`);
      return { status: "partial_delete_failed", ids };
    }
  }
  if (missed.length) {
    say(`  ${missed.length} atom(s) without their correspondents: run backfill-gmail-correspondents.mjs to record them`);
    return { status: "partial_mentions", ids };
  }
  return { status: "ok", ids };
}

/** One target re-atomized: its status and, live, the atoms' ids. */
async function processOne(brain, old, earlier, { dryRun, minWords, atomize, selfEmails }, log) {
  const say = (msg) => log(`  [${old.id}] ${msg}`);
  const oldGmail = gmailOf(old) ?? {};

  // An earlier run's atoms: its whole set is finished (no model call); a set it stopped inside is left to the user.
  if (earlier?.length) {
    const set = wholeSet(earlier);
    if (!set) {
      say(`an earlier run stopped after capturing ${earlier.length} atom(s) of an incomplete set (${earlier.map((a) => a.id).join(", ")}): the whole-body thought kept; delete those atoms (delete_thought takes their ids) and re-run`);
      return { status: "partial_earlier_run" };
    }
    say(`an earlier run captured its ${set.length} atoms: finishing it, the model not asked`);
    if (dryRun) return { status: "dry_ok" };
    const ids = set.map((a) => a.id);
    return finish(brain, old, ids, await recordAll(brain, ids, oldGmail, selfEmails, say), say);
  }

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
    // The mail's own line, so a dry run shows whose mail it is (review pass 2: ids and atom text alone).
    say(`  DRY ${prefix.length > 240 ? `${prefix.slice(0, 240)}...` : prefix}`);
    for (const [i, a] of atoms.slice(0, 4).entries()) say(`  DRY atom ${i + 1}/${atoms.length}: ${a.slice(0, 140)}${a.length > 140 ? "..." : ""}`);
    if (atoms.length > 4) say(`  ...+${atoms.length - 4} more`);
    return { status: "dry_ok", atomCount: atoms.length };
  }

  const { kept, source, dropped } = carried(old.metadata);
  if (dropped.length) say(`left out of the atoms' metadata (the server writes these itself, or capture refuses their shape): ${dropped.join(", ")}`);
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
    // A capture that landed on another thought: its key matched one (`keyed: "matched"`, an atom another run captured
    // meanwhile), or its text is one a thought keeping another key holds (`"held"`). That thought is not this atom:
    // stop before the delete, so no text is lost; what stands then is another run's to say (review pass 2: it promised
    // a finish, and a kept thought another run may have deleted).
    if (captured.keyed === "matched" || captured.keyed === "held") {
      say(`atom ${i + 1} landed on another thought (${captured.id}, keyed ${captured.keyed}): stopped before this run's delete; re-run, which says what is left`);
      return { status: "partial_key_matched", ids: [...ids, captured.id] };
    }
    ids.push(captured.id);
  }
  say(`captured atoms ${ids.join(", ")}`);
  return finish(brain, old, ids, await recordAll(brain, ids, oldGmail, selfEmails, say), say);
}

/**
 * Re-atomize the targets. `atomize` turns a body into atoms (the model provider's, by default; the suites' stub);
 * returns the run's counts. A 403 (a key that may not write) ends the run at once, the counts as they stood.
 */
export async function reAtomize(brain, { id = null, all = false, dryRun = false, limit = 0, minWords = 150, atomize, selfEmails = new Set() }, log = console.log) {
  if (!dryRun && (id || all)) {
    const missing = await notCallable(brain, WRITES);
    if (missing?.length) throw new Error(`the key may not call ${missing.join(", ")}: a live run needs a write key; nothing was tried (use --dry-run with a read key)`);
  }
  const { list, atomsOf } = await targets(brain, { id, all, limit, minWords }, log);
  log(`[re-atomize] ${dryRun ? "DRY-RUN " : ""}targets: ${list.length}`);
  const stats = { ok: 0, dry_ok: 0, skipped: 0, failed: 0 };
  for (const t of list) {
    try {
      const r = await processOne(brain, t, atomsOf.get(t.id), { dryRun, minWords, atomize, selfEmails }, log);
      if (r.status === "ok") stats.ok++;
      else if (r.status === "dry_ok") stats.dry_ok++;
      else if (r.status.startsWith("skip")) stats.skipped++;
      else stats.failed++;
    } catch (err) {
      log(`  [${t.id}] FATAL: ${err.message}`);
      stats.failed++;
      if (fatal(err)) { log("[re-atomize] stopped: the key may not write (403); nothing more is tried"); break; }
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

const USAGE = `bun re-atomize-gmail-thought.mjs --id=<thought id> | --all [--limit=N] [--min-words=N] [--dry-run] [--provider=openrouter|anthropic|claude-cli]
  Env: BRAIN_URL, BRAIN_KEY (write scope; read for --dry-run), OPENROUTER_API_KEY or ANTHROPIC_API_KEY, SELF_EMAILS (optional).`;

function parseArgs(argv) {
  const args = { id: null, all: false, dryRun: false, limit: 0, minWords: 150, provider: null, help: false };
  for (const a of argv) {
    if (a.startsWith("--id=")) args.id = a.slice("--id=".length).trim() || null;
    else if (a === "--all") args.all = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a.startsWith("--limit=")) args.limit = parseInt(a.slice("--limit=".length), 10) || 0;
    else if (a.startsWith("--min-words=")) { const n = parseInt(a.slice("--min-words=".length), 10); args.minWords = Number.isFinite(n) && n >= 0 ? n : 150; }
    else if (a === "--help") args.help = true;
    else if (a.startsWith("--provider=")) args.provider = a.slice("--provider=".length);
    else throw new Error(`unknown argument: ${a.slice(0, 40)}`);
  }
  if (!args.help && !args.id && !args.all) throw new Error("pass --id=<thought id> or --all (or --help)");
  return args;
}

if (import.meta.main) {
  const env = loadEnv(path.join(path.dirname(fileURLToPath(import.meta.url)), ".env.local"));
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) { console.log(USAGE); process.exit(0); }
    const brain = brainFromEnv(env);
    const stats = await reAtomize(brain, { ...args, atomize: providerAtomizer(env, args.provider), selfEmails: selfEmailsOf(env) });
    console.log(`\n[re-atomize] done. ok=${stats.ok} dry=${stats.dry_ok} skipped=${stats.skipped} failed=${stats.failed}`);
    if (stats.failed) process.exit(1);
  } catch (err) {
    console.error(`[re-atomize] FATAL: ${err.message}`);
    process.exit(1);
  }
}
