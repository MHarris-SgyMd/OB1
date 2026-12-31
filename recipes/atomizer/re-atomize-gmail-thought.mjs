#!/usr/bin/env bun
/**
 * re-atomize-gmail-thought.mjs — split a whole-body Gmail thought into atoms, through the brain's REST core
 * (SMD-2140). For each target:
 *
 *   1. Parse the `[Email from X | ...]` prefix and the body.
 *   2. Atomize the body with the chosen model provider; a call that ends without a split (one atom, over MAX_ATOMS, or
 *      a failure) marks the mail kept whole (KEPT_WHOLE) and stops there.
 *   3. With two atoms or more, capture each through capture_thought: the prefix tagged `atom N of M`, the old
 *      thought's metadata with the atom's place in `gmail`, trust `ingested` (an atom is the email's own words), and
 *      a client_key derived from the old thought's id and the atom's index (atomKey).
 *   4. Record each atom's correspondents (record_thought_mentions, source `gmail-header`).
 *   5. Delete the old thought through delete_thought, which audits it under this key; its mentions go with it.
 *
 * An atom is captured, so it carries the time of the run (the email's date stays in its metadata); no reply edges are
 * moved (`thought_edges` is in neither brain; the reply structure stays in the Gmail metadata, decided 2026-10-26).
 *
 * A run is not one transaction. Every run reads the Gmail thoughts, and any naming one in re_atomized_from, through
 * list_thoughts' has_metadata (SMD-5432), and gathers the atoms earlier runs captured, by the thought each was cut
 * from: a thought whose earlier run captured its whole set and stopped before the delete is finished from those
 * atoms, the model not asked again; one whose run stopped between its captures keeps its whole-body thought and names
 * the atoms to delete before a re-run. A cited thought's delete is refused (the core's citation rule) and said, the
 * atoms kept: pass delete_thought's detach_citations yourself once you have looked. A mail other thoughts name in
 * `re_atomized_from` without this tool's key is left out and named, never split.
 *
 * Usage (Bun):
 *   bun re-atomize-gmail-thought.mjs --id=<thought id> [--dry-run]
 *   bun re-atomize-gmail-thought.mjs --all [--limit=5] [--min-words=300] [--retry-kept]
 *   bun re-atomize-gmail-thought.mjs --help
 *
 * Env (from .env.local beside this script, or the process's):
 *   BRAIN_URL           required: the brain's REST core (http://127.0.0.1:8000/api, opened by compose.api-public.yaml)
 *   BRAIN_KEY           required: a key of write scope (capture, delete and mentions)
 *   OPENROUTER_API_KEY  required for --provider=openrouter (the default)
 *   ANTHROPIC_API_KEY   required for --provider=anthropic
 *   SELF_EMAILS         optional comma list of your own addresses, left out of each atom's correspondents
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { atomizeText } from "../_shared/atomize-text.mjs";
import { atomKey, brainFromEnv, gmailOf, notCallable, ownAtom, thoughts, value, whole, wholeNumber, wholeSet } from "./lib/brain.mjs";
import { correspondentMentions, loadEnv, recordCorrespondents, selfEmailsOf } from "./lib/entity-resolver.mjs";

/** An atom's client_key, from lib/brain.mjs, where ownAtom reads it for this walk and the audit's. */
export { atomKey };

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
 * Keys capture classifies for itself, honouring a caller's valid value over its own (core/writes.ts: `genre`): left
 * out, so each atom is classified on its own text, not the whole mail's (review pass 2).
 */
const CLASSIFIED = ["genre"];
/** A metadata key capture takes: 2–40 lower-case letters, digits and underscores, a letter first. */
const META_KEY = /^[a-z][a-z0-9_]{1,39}$/;
/** capture_thought's `source`: lower-case letters, digits and hyphens, 2–40, a letter or digit first. */
const SOURCE = /^[a-z0-9][a-z0-9-]{1,39}$/;

/**
 * What of the old thought's metadata an atom carries: every key capture takes, its `source` as capture's own argument
 * where it fits that rule, and the keys left out, by name: the server's own, which the server writes again; `genre`,
 * which capture classifies per atom; this tool's KEPT_WHOLE marker, the mail's alone; and any key capture's shape
 * refuses, such as a camelCase one.
 */
export function carried(metadata) {
  const kept = {}, dropped = [];
  const source = typeof metadata?.source === "string" && SOURCE.test(metadata.source) ? metadata.source : undefined;
  for (const [k, v] of Object.entries(metadata ?? {})) {
    if (k === "source" && source) continue;
    if (k === "source" || RESERVED_META.includes(k) || CLASSIFIED.includes(k) || k === KEPT_WHOLE || !META_KEY.test(k)) dropped.push(k);
    else kept[k] = v;
  }
  return { kept, source, dropped };
}

/** The --all run's cap when --limit is not given: a run asks the model of at most this many mails and says when more follow. */
const DEFAULT_CAP = 1000;
/** The default --min-words: a body shorter than this is not split (the audit's --id list counts with it too). */
export const MIN_WORDS = 150;
/** The most atoms a mail may come back as: more is the model's answer gone wrong, or a mail's text steering it (review pass 3). */
export const MAX_ATOMS = 50;

/**
 * The marker a live run writes, through update_thought's metadata patch, on a mail a model call left whole: `reason`
 * `one_atom` (the model kept it whole), `over_cap` (more than MAX_ATOMS) or `failed` (the call threw), with the
 * provider asked and when. `--all` leaves a marked mail out unless `--retry-kept` is given, so no mail holds a place
 * and a model call on every run (the maintainer's choice of 2026-12-17). It is never carried into an atom.
 */
export const KEPT_WHOLE = "atomize_kept_whole";
/** Model failures in a row that end a run as a setup fault (a revoked key, a provider down), each mail marked. */
export const FAILURE_STREAK = 3;

/** A target that can be split: an `[Email …]` prefix and a body of at least `minWords` words. */
export const splittable = (t, minWords) => {
  const { prefix, body } = parsePrefixAndBody(t.content);
  return Boolean(prefix) && words(body) >= minWords;
};
/** splittable, a text the walk gave cut (SMD-3251) counted whole where its shown part is too short to say. */
export const splittableWhole = async (brain, t, minWords) => {
  if (splittable(t, minWords)) return true;
  const read = await whole(brain, t);
  return read !== null && read !== t && splittable(read, minWords);
};

/**
 * The targets and the atoms earlier runs captured. One read of the Gmail thoughts and those naming one in
 * re_atomized_from (has_metadata, SMD-5432; every thought on a brain before it), whichever the mode, gathers the
 * re-atomizer's own atoms (ownAtom: its recorded client_key) by the thought each was cut from, so a thought whose
 * earlier run stopped before its delete is finished from them, not asked of the model again (review pass 1: a re-run
 * mixed two answers); a mail other thoughts name without that key is parked, named and left out, in either mode.
 * With --id the one thought, read by fetch, must be a whole-body Gmail thought; one gone counts as done. With --all
 * the choice is made after the walk, when every earlier atom is known, over the whole-body Gmail thoughts, oldest
 * first: one with an earlier whole set is finished with no model call, outside the cap; one with an incomplete set
 * is named and left out, so it holds no place on every run; one the model kept whole is left out unless `retryKept`;
 * of the rest, those with a prefix and at least `minWords` body words, at most `limit` (DEFAULT_CAP when unset). A
 * thought skipped for its words takes no place in the cap (review pass 1: a thousand short ones held it). Returns,
 * beside the list and `atomsOf`, the mails left out (`stuck`: incomplete or parked), the count past the cap (`more`),
 * and those marked (`kept`), refused and gone.
 */
async function targets(brain, { id, all, limit, minWords, retryKept, dryRun }, log) {
  const atomsOf = new Map();
  const list = [];
  const out = { list, atomsOf, stuck: [], parked: [], more: 0, kept: 0, refused: 0, gone: 0 };
  if (!id && !all) return out;
  const wholeBodied = [];
  let named = null;
  if (id) {
    let t;
    try {
      t = await value(brain, "fetch", { id });
    } catch (err) {
      if (err.code !== "NOT_FOUND") throw err;
      // Gone is done, as for a delete that finds it gone: finished by an earlier run, or deleted (review pass 4).
      log(`  [${String(id).slice(0, 80)}] not found: no thought has that id (deleted, or finished by an earlier run)`);
      out.gone++;
      return out;
    }
    // fetch adds the thought's times to its metadata: not the mail's metadata, so no atom carries them (review pass 1).
    const { created_at: _c, updated_at: _u, ...metadata } = t.metadata ?? {};
    named = { id: t.id, content: t.text, metadata };
    const g = gmailOf(named);
    if (!g) { log(`  [${t.id}] not a Gmail thought (no gmail object in its metadata): refused`); out.refused++; return out; }
    if (!wholeBody(g)) { log(`  [${t.id}] an atom already (atom ${Number(g.atom_index) + 1} of ${g.atom_count}): refused`); out.refused++; return out; }
  }
  // A thought naming a mail in `re_atomized_from` without this tool's key: an atom of the PostgREST script (which wrote
  // none), or one another key planted. Either way not this run's to finish from, nor to split over: the mail is left
  // out and named, for its owner to settle (review pass 4: an older script's atoms had the mail split a second time).
  const unknownOf = new Map();
  // The Gmail thoughts, and any thought naming one in re_atomized_from, each read once (the atoms hold both keys).
  for await (const t of thoughts(brain, { holding: ["gmail", "re_atomized_from"] }, log)) {
    const from = t.metadata?.re_atomized_from;
    if (typeof from === "string") {
      if (ownAtom(from, t)) atomsOf.set(from, [...(atomsOf.get(from) ?? []), t]);
      else unknownOf.set(from, [...(unknownOf.get(from) ?? []), t.id]);
    }
    if (named) continue;
    const g = gmailOf(t);
    if (g && wholeBody(g)) wholeBodied.push(t);
  }
  const unknownSaid = (mailId) => `  [${mailId}] named in re_atomized_from by thought(s) that are not this tool's atoms (${unknownOf.get(mailId).slice(0, 10).join(", ")}): an older script's atoms, or another key's; left out — README, Partial-failure recovery`;
  if (named) {
    if (unknownOf.has(named.id)) { log(unknownSaid(named.id)); out.parked.push(named.id); return out; }
    const mark = named.metadata?.[KEPT_WHOLE];
    if (mark) log(`  [${named.id}] marked ${KEPT_WHOLE} (${String(mark.reason ?? "one_atom").slice(0, 20)}, ${String(mark.at ?? "").slice(0, 30)}): --id asks again`);
    list.push(named);
    return out;
  }
  const cap = limit > 0 ? limit : DEFAULT_CAP;
  let fresh = 0;
  for (const t of wholeBodied) {
    const earlier = atomsOf.get(t.id);
    if (unknownOf.has(t.id)) { log(unknownSaid(t.id)); out.parked.push(t.id); continue; }
    if (earlier?.length) { if (wholeSet(earlier)) list.push(t); else out.stuck.push(t.id); continue; }
    if (!(await splittableWhole(brain, t, minWords))) continue;
    if (t.metadata?.[KEPT_WHOLE] && !retryKept) { out.kept++; continue; }
    if (fresh < cap) { fresh++; list.push(t); } else out.more++;
  }
  if (out.stuck.length) log(`[re-atomize] ${out.stuck.length} thought(s) an earlier run stopped inside, an incomplete set of atoms standing, left out: ${out.stuck.slice(0, 20).join(", ")}${out.stuck.length > 20 ? ", ..." : ""}; run --id=<id> --dry-run on one to see its atoms, delete them (README, Partial-failure recovery), then re-run`);
  if (out.parked.length) log(`[re-atomize] ${out.parked.length} mail(s) named by thoughts that are not this tool's atoms, each named above, left out: look at those thoughts (README, Partial-failure recovery)`);
  if (out.kept) log(`[re-atomize] ${out.kept} mail(s) an earlier run's model call left whole (marked ${KEPT_WHOLE}), left out (--retry-kept asks again)`);
  if (out.more) log(`[re-atomize] ${out.more} more whole-body Gmail thought(s) follow past the cap of ${cap}${dryRun ? "" : `: re-run${limit > 0 ? "" : ", or pass --limit=N"}`}`);
  return out;
}

/** The operations a live run calls: the key is asked for them before the walk. */
const WRITES = ["capture_thought", "record_thought_mentions", "delete_thought", "update_thought"];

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
      const cited = err.code === "REFUSED_CITED" ? "; other thoughts cite it: once you have looked, delete it with detach_citations (README, Partial-failure recovery)" : "";
      say(`not deleted, the atoms kept: ${err.message}${cited}`);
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
async function processOne(brain, old, earlier, { dryRun, minWords, atomize, provider, selfEmails }, log) {
  const say = (msg) => log(`  [${old.id}] ${msg}`);
  const oldGmail = gmailOf(old) ?? {};

  // An earlier run's atoms: its whole set is finished (no model call); a set it stopped inside is left to the user.
  if (earlier?.length) {
    const set = wholeSet(earlier);
    if (!set) {
      const counts = new Set(earlier.map((a) => Number(a.metadata?.gmail?.atom_count)));
      const what = counts.size > 1 ? `atoms of more than one run (${earlier.length})` : `${earlier.length} atom(s) of an incomplete set`;
      say(`an earlier run left ${what} (${earlier.map((a) => a.id).join(", ")}): the whole-body thought kept; delete those atoms (delete_thought takes their ids) and re-run`);
      return { status: "partial_earlier_run" };
    }
    say(`an earlier run captured its ${set.length} atoms: ${dryRun ? "a live run finishes it" : "finishing it"}, the model not asked`);
    if (dryRun) return { status: "dry_ok" };
    const ids = set.map((a) => a.id);
    return finish(brain, old, ids, await recordAll(brain, ids, oldGmail, selfEmails, say), say);
  }

  // The whole text, before any of it is split: list_thoughts cuts a long mail to its start (SMD-3251), and what the model
  // is not given is in no atom when the mail is deleted.
  const mail = await whole(brain, old);
  if (mail === null) { say("the mail is gone already (deleted, or another run finished it)"); return { status: "gone" }; }
  const { prefix, body } = parsePrefixAndBody(mail.content);
  if (!prefix) { say("no [Email ...] prefix: skipped (it cannot be split safely)"); return { status: "skip_no_prefix" }; }
  const bodyWords = words(body);
  if (bodyWords < minWords) { say(`body of ${bodyWords} words: skipped (under ${minWords})`); return { status: "skip_short" }; }
  // A call that ends without a split marks the mail (live), whatever the reason, so it holds no place on later runs.
  const mark = async (reason, status, words_) => {
    if (dryRun) { say(`${words_}: a live run marks it (${KEPT_WHOLE}, ${reason})`); return { status: status === "kept_whole" ? "skip_single_atom" : status }; }
    try {
      await value(brain, "update_thought", { id: old.id, metadata_patch: { [KEPT_WHOLE]: { at: new Date().toISOString(), provider, reason } } });
    } catch (err) {
      if (fatal(err) || err.code !== "NOT_FOUND") throw err;
      say(`${words_}; the mail is gone already (another run finished it)`);
      return { status: "gone" };
    }
    say(`${words_}: marked (${KEPT_WHOLE}, ${reason}); --all leaves it out from now on, --retry-kept asks again`);
    return { status };
  };
  let atoms;
  try {
    atoms = await atomize(body);
  } catch (err) {
    // The model not answered is a failure, not a skip: a run where nothing could be split exits as one (review pass 3).
    return mark("failed", "failed_atomize", `atomize failed: ${String(err.message).slice(0, 200)}`);
  }
  if (atoms.length > MAX_ATOMS) return mark("over_cap", "failed_too_many", `the model returned ${atoms.length} atoms, over ${MAX_ATOMS}: nothing captured, the mail kept`);
  if (atoms.length < 2) return mark("one_atom", "kept_whole", "one atom: kept whole");
  say(`${atoms.length} atoms`);
  if (dryRun) {
    // The mail's own line, so a dry run shows whose mail it is (review pass 2: ids and atom text alone).
    say(`  DRY ${prefix.length > 240 ? `${prefix.slice(0, 240)}...` : prefix}`);
    for (const [i, a] of atoms.slice(0, 4).entries()) say(`  DRY atom ${i + 1}/${atoms.length}: ${a.slice(0, 140)}${a.length > 140 ? "..." : ""}`);
    if (atoms.length > 4) say(`  ...+${atoms.length - 4} more`);
    return { status: "dry_ok", atomCount: atoms.length };
  }

  const { kept, source, dropped } = carried(old.metadata);
  if (dropped.length) say(`left out of the atoms' metadata (the server's own keys, one it classifies, this tool's marker, or a shape capture refuses): ${dropped.join(", ")}`);
  const at = new Date().toISOString();
  // Who captured the mail: the atoms are captured under this run's key, so the old thought's actor is kept beside them
  // (review pass 3: another key's mail became the operator's).
  const fromActor = typeof old.metadata?.actor_name === "string" ? { re_atomized_from_actor: old.metadata.actor_name } : {};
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
        ...fromActor,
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
 *   ok, dry_ok   targets done (live) or shown (dry)
 *   skipped      too short, no prefix, or (a dry run) one atom
 *   kept_whole   mails the model kept whole, marked
 *   failed       the model failed or overran, a capture, mention or delete refused, or an incomplete earlier set
 *   left_out     mails left out: an incomplete earlier set, or thoughts of unknown origin naming the mail
 *   refused      an --id that names no whole-body Gmail thought; gone: one deleted or finished already (done)
 *   more         fresh mails past the cap
 *   stopped      a 403, or FAILURE_STREAK model failures in a row: a setup fault, the rest not tried
 */
export async function reAtomize(brain, { id = null, all = false, dryRun = false, limit = 0, minWords = MIN_WORDS, retryKept = false, atomize, provider = "openrouter", selfEmails = new Set() }, log = console.log) {
  if (!dryRun && (id || all)) {
    const missing = await notCallable(brain, WRITES);
    if (missing?.length) throw new Error(`the key may not call ${missing.join(", ")}: a live run needs a write key; nothing was tried (use --dry-run with a read key)`);
  }
  const { list, atomsOf, stuck, parked, more, refused, gone } = await targets(brain, { id, all, limit, minWords, retryKept, dryRun }, log);
  log(`[re-atomize] ${dryRun ? "DRY-RUN " : ""}targets: ${list.length}`);
  const stats = { ok: 0, dry_ok: 0, skipped: 0, kept_whole: 0, failed: 0, left_out: stuck.length + parked.length, refused, gone, more, stopped: false };
  let streak = 0;
  for (const t of list) {
    try {
      const r = await processOne(brain, t, atomsOf.get(t.id), { dryRun, minWords, atomize, provider, selfEmails }, log);
      streak = r.status === "failed_atomize" ? streak + 1 : 0;
      if (streak >= FAILURE_STREAK) {
        stats.failed++;
        stats.stopped = true;
        log(`[re-atomize] stopped: the model failed ${FAILURE_STREAK} times in a row (check the provider's key and reach); those mails are marked, --retry-kept asks again`);
        break;
      }
      if (r.status === "ok") stats.ok++;
      else if (r.status === "gone") stats.gone++;
      else if (r.status === "dry_ok") stats.dry_ok++;
      else if (r.status === "kept_whole") stats.kept_whole++;
      else if (r.status.startsWith("skip")) stats.skipped++;
      else stats.failed++;
    } catch (err) {
      log(`  [${t.id}] failed: ${err.message}`);
      stats.failed++;
      if (fatal(err)) { stats.stopped = true; log("[re-atomize] stopped: the key may not write (403); nothing more is tried"); break; }
    }
  }
  return stats;
}

/**
 * The run's exit code, for a loop that calls it (review pass 3: a run where the model failed for every mail exited 0;
 * review pass 4: "more follow" exited 0, a 403 mid-run 2):
 *   0  nothing left: every target done, shown, gone, skipped for its words, or marked
 *   1  a setup fault: before any target, or a 403 or a failure streak mid-run — fix it, then re-run
 *   2  a target failed, was left out, or --id named no whole-body Gmail thought — read the lines above
 *   3  the run went well and more mails follow past the cap — re-run
 */
export const exitCodeOf = (stats) => (stats.stopped ? 1 : stats.failed || stats.left_out || stats.refused ? 2 : stats.more ? 3 : 0);

/**
 * The providers the re-atomizer offers mail to: the two HTTP APIs, which only generate text, as the shared atomizer
 * offers no other (SMD-5449 removed `claude-cli`).
 */
export const PROVIDERS = ["openrouter", "anthropic"];

/** The provider's atomizer with the keys the run needs, refused before any call when a key is missing. */
function providerAtomizer(env, provider) {
  const opts = { timeoutMs: 180_000, minAtoms: 1, provider };
  if (provider === "anthropic") {
    opts.anthropicApiKey = env.ANTHROPIC_API_KEY;
    if (!opts.anthropicApiKey) throw new Error("--provider=anthropic needs ANTHROPIC_API_KEY in .env.local or the process's env");
  } else {
    opts.openrouterApiKey = env.OPENROUTER_API_KEY;
    if (!opts.openrouterApiKey) throw new Error("--provider=openrouter (the default) needs OPENROUTER_API_KEY in .env.local or the process's env");
  }
  return (body) => atomizeText(body, opts);
}

const USAGE = `bun re-atomize-gmail-thought.mjs --id=<thought id> | --all [--limit=N] [--min-words=N] [--retry-kept] [--dry-run] [--provider=openrouter|anthropic]
  --limit       --all asks the model of at most N mails a run (default ${DEFAULT_CAP})
  --min-words   a body shorter than this is not split (default ${MIN_WORDS})
  --retry-kept  --all asks again of mails an earlier model call left whole (marked ${KEPT_WHOLE}: one atom, over the cap, or failed)
  --provider    openrouter (default) or anthropic
  Env: BRAIN_URL, BRAIN_KEY (write scope; read for --dry-run), OPENROUTER_API_KEY or ANTHROPIC_API_KEY, SELF_EMAILS (optional).
  Exit: 0 nothing left; 1 a setup fault (re-run once fixed); 2 a target failed, was left out or was refused (the lines above say which); 3 more follow past the cap (re-run).`;

export function parseArgs(argv) {
  const args = { id: null, all: false, dryRun: false, limit: 0, minWords: MIN_WORDS, retryKept: false, provider: "openrouter", help: false };
  for (const a of argv) {
    if (a.startsWith("--id=")) { args.id = a.slice("--id=".length).trim(); if (!args.id) throw new Error("--id takes a thought's id"); }
    else if (a === "--all") args.all = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--retry-kept") args.retryKept = true;
    else if (a.startsWith("--limit=")) args.limit = wholeNumber("--limit", a.slice("--limit=".length));
    else if (a.startsWith("--min-words=")) args.minWords = wholeNumber("--min-words", a.slice("--min-words=".length));
    else if (a === "--help" || a === "-h") args.help = true;
    else if (a.startsWith("--provider=")) {
      args.provider = a.slice("--provider=".length);
      if (!PROVIDERS.includes(args.provider)) throw new Error(`--provider takes ${PROVIDERS.join(" or ")}, not ${JSON.stringify(args.provider.slice(0, 20))}`);
    }
    else throw new Error(`unknown argument: ${a.slice(0, 40)}`);
  }
  if (args.help) return args;
  if (args.id && args.all) throw new Error("pass --id=<thought id> or --all, not both");
  if (args.retryKept && !args.all) throw new Error("--retry-kept goes with --all (--id asks again of a marked mail by itself)");
  if (!args.id && !args.all) throw new Error("pass --id=<thought id> or --all (or --help)");
  return args;
}

if (import.meta.main) {
  const env = loadEnv(path.join(path.dirname(fileURLToPath(import.meta.url)), ".env.local"));
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) { console.log(USAGE); process.exit(0); }
    const atomize = providerAtomizer(env, args.provider);
    const brain = brainFromEnv(env);
    const stats = await reAtomize(brain, { ...args, atomize, selfEmails: selfEmailsOf(env) });
    console.log(`\n[re-atomize] done. ok=${stats.ok} dry=${stats.dry_ok} skipped=${stats.skipped} kept_whole=${stats.kept_whole} failed=${stats.failed} left_out=${stats.left_out} refused=${stats.refused} gone=${stats.gone} more=${stats.more}${stats.stopped ? " stopped" : ""}`);
    process.exit(exitCodeOf(stats));
  } catch (err) {
    console.error(`[re-atomize] FATAL: ${err.message}`);
    process.exit(1);
  }
}
