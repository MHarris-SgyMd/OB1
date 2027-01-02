// The write operations (SMD-2283 PR 2): what capture_thought, update_thought
// and delete_thought did inside their MCP closures, as functions of a principal
// and a typed input. Each returns the typed value — the facts its reply is
// built from — or a typed refusal (core/refusal.ts), and throws a fault; the
// MCP registration renders it in the words it always has (render.ts), and the
// REST core (SMD-2284) answers it as JSON.

import { createHash } from "node:crypto";
import { providerDown, shownBase, type EmbedConfig, type EmbeddedCapture } from "../embed.ts";
import { embeddingProviderError, providerLogWords, type EmbeddingProviderError } from "./provider-refusal.ts";
import { heardFrom } from "../provider-health.ts";
import { ItemRefused } from "../open-items.ts";
import { writerScope } from "./caller.ts";
import { extractMetadata, metadataRefused, metadataUnavailable, TAG_KEYS } from "../metadata.ts";
import { forWriter, inferPriority, inferredStatement, type Inferred } from "../priority-infer.ts";
import { captureLineage } from "../lineage.ts";
import { classifyGenre } from "../genre.ts";
import { requestTimeoutMs, resolveJevConfig, type JevConfig } from "../jev.ts";
import { decideCalls, type EgressSubject } from "../egress.ts";
import { UUID_RE, type ActorStamp, type Citation, type ForgetEvidence, type ForgetResult, type RecaptureLabel, type ThoughtStore, type WriteEvent } from "../store.ts";
import { canRead, type Principal } from "../auth.ts";
import { citeRows, type Ctx } from "./context.ts";
import { SUPPORT_ENTRIES_MAX, supportUnavailable, type SupportRecordInput, type SupportWrite } from "../support.ts";
import { UPSTREAM_READER_KINDS, upstreamsUnavailable, type UpstreamInput, type UpstreamsWrite } from "../upstreams.ts";
import { EVIDENCE_LIMITS, META_BYTES_MAX, META_DEPTH_MAX, META_KEYS_MAX, META_SCALAR_KEYS, META_VALUE_MAX, SOURCE_RE, TICKET_META_KEYS, ok, refuse, type MetadataProblem, type Outcome, type Refusal } from "./refusal.ts";
import type { Input } from "./schemas.ts";
import { isoTime } from "./since.ts";
import { statesWindow, windowEvent, windowRaised, type CapturedWindow, type EditedWindow } from "./windows.ts";
import { PASS_SETTLED_PREFIX } from "../consolidate.ts";
import type { Reviewer } from "../proposal-review.ts";
import type { PartWriterFlag } from "../part-review.ts";
import { faultCode, readFailedLine, sqlState } from "../sqlstate.ts";
import { isRecord } from "../is-record.ts";

// A caller-set metadata key (SMD-2014): lower-case, starts with a letter, 2-40
// characters — the shape a reader can filter on. The server owns some keys of
// `metadata`, and a caller naming one is refused rather than silently overruled
// by the merge below: `source` (the origin label, set from the `source` arg),
// the extractor's tag set (TAG_KEYS: type, topics, people…), the actor columns
// migration 050 stamps from the key and the trust migration 073 stamps beside
// them (SMD-1724), the embedding model migration 021 records,
// and the extractor's own failure marker. Everything else — `summary_model`,
// which the session hook sets when a local model wrote the summary — is the
// caller's to add. `client_key` is set only through capture_thought's own
// argument (SMD-3314), and no patch moves it.
//
// A key that cannot read is also refused the ticket keys (TICKET_META_KEYS,
// SMD-2617): 068's ticket head reads them from any row carrying `issue`, so a
// capture-only key could set the status every thought filed under the ticket
// reads; and on a pasted ticket header, with Linear's status, the watermark
// would have board-sync call the ticket unchanged, so Linear's edits to its
// text never reach the brain (changes/smd-2617.md). `ticket` files a thought
// under a ticket and is read ahead of `issue`; a write key's later merge onto
// the key's row kept it, so that writer's thought read another ticket's status
// (SMD-2657). A write key keeps them:
// it can edit any thought through update_thought anyway.
const META_KEY_RE = /^[a-z][a-z0-9_]{1,39}$/;
/**
 * Origin labels capture_thought's `source` and update_thought's `metadata_patch` refuse (SMD-3600): the board's, which board-sync and ingest-records
 * write through the store directly, never through this door. A ticket row under it is one board-sync's release
 * of a closed ticket's claims trusts (migration 118), so a key that could write one could end other keys' claims.
 */
const IMPORTER_SOURCES: ReadonlySet<string> = new Set<string>(["linear"]);
/**
 * A plugin's labels on a thought (SMD-5384). Each plugin of the tree (`plugins`, Ctx.pluginNames: the registry's,
 * whether or not this brain runs it, less core/index.ts's LABEL_FREE_PLUGINS) owns:
 * - its name as a source: a capture's `source`, a patch's, or the text of any other key a reader takes for `source`
 *   (`Source`, `source_`, a nested `source`), a string or a list of them;
 * - its name with hyphens made underscores as a metadata key, alone or before `_` (`agent_memory`,
 *   `agent_memory_provenance`), at any depth.
 * A reader takes either as that plugin's word, so only that plugin's own ctx.call writes one (`caller`:
 * CallOptions.plugin, set by the core from the manifest, never by the caller). Each function here answers the owning
 * plugin, or undefined when none owns the label or the owner is the caller. The longest name wins, so one plugin's
 * name starting another's takes nothing of it. Labels are compared folded (`labelFold`), since a patch's keys, a
 * capture's nested ones and a source's text are held to no shape.
 */
function sourceOwner(plugins: readonly string[], source: string, caller: string | undefined): string | undefined {
  const folded = labelFold(source);
  const owner = foldedNames(plugins).find((p) => p.own === folded)?.name;
  return owner === caller ? undefined : owner;
}
function keyOwner(plugins: readonly string[], folded: string, caller: string | undefined): string | undefined {
  let owner: string | undefined;
  for (const { name, own } of foldedNames(plugins)) {
    if ((folded === own || folded.startsWith(`${own}_`)) && name.length > (owner?.length ?? 0)) owner = name;
  }
  return owner === caller ? undefined : owner;
}
/** The plugins' names folded once per list (review pass 3: each key folded every name again, eleven times over). */
const FOLDED_NAMES = new WeakMap<readonly string[], { name: string; own: string }[]>();
function foldedNames(plugins: readonly string[]): { name: string; own: string }[] {
  let folded = FOLDED_NAMES.get(plugins);
  if (!folded) FOLDED_NAMES.set(plugins, folded = plugins.map((name) => ({ name, own: labelFold(name) })));
  return folded;
}
/**
 * The label one key and its value make: a key under a plugin's name, or a key a reader takes for `source` whose text,
 * or any text in a list it holds, names a plugin. A patch's own top-level `source` is held to its alphabet before
 * this; anywhere else it is a key like another.
 */
function labelOwner(plugins: readonly string[], key: string, value: unknown, caller: string | undefined): string | undefined {
  const folded = labelFold(key); // once: keyOwner and the `source` test read the same fold
  return keyOwner(plugins, folded, caller) ?? (folded === "source" ? sourceTextOwner(plugins, value, caller) : undefined);
}
/** The plugin a source's value names: the text itself, or any text in a list, lists in lists included; an object's keys are walked as keys. */
function sourceTextOwner(plugins: readonly string[], value: unknown, caller: string | undefined): string | undefined {
  const stack: unknown[] = [value];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "string") {
      const owner = sourceOwner(plugins, v, caller);
      if (owner !== undefined) return owner;
    } else if (Array.isArray(v)) for (const x of v) stack.push(x); // a loop, not a spread: a long list would pass too many arguments
  }
  return undefined;
}
/**
 * The label at any depth of a metadata value: a nested object's keys are shown to a reader as a top-level key's are.
 * Walked without recursion, as patchTextProblem walks, a patch's depth being the caller's.
 */
function nestedKeyOwner(plugins: readonly string[], value: unknown, caller: string | undefined): string | undefined {
  const stack: unknown[] = [value];
  while (stack.length) {
    const v = stack.pop();
    if (v === null || typeof v !== "object") continue;
    for (const [name, x] of Object.entries(v)) {
      const owner = Array.isArray(v) ? undefined : labelOwner(plugins, name, x, caller);
      if (owner !== undefined) return owner;
      stack.push(x);
    }
  }
  return undefined;
}
/**
 * A label as a reader takes it: compatibility forms made one (NFKC); characters that show nothing dropped (format and
 * default-ignorable characters: a zero-width space, a soft hyphen, a variation selector, a combining grapheme joiner,
 * a Hangul filler); a camel-case word break made a separator, a run of capitals before a word's included
 * (`AGENTMemory`); case ignored; every run of anything but letters and digits one `_` (a dash, a minus sign, a dot, a
 * colon, a space); separators at either end dropped. A letter from another script that looks like a Latin one is not
 * folded: no list of those is complete.
 */
function labelFold(label: string): string {
  return label.normalize("NFKC").replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "").replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1_$2").replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1_$2")
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "");
}
// `evidence` is append_thought_evidence's list (SMD-2690): with nested values a capture could otherwise plant entries
// fetch shows as evidence, or fill the list so every append is refused (SMD-4769).
export const RESERVED_META: ReadonlySet<string> = new Set<string>([...TAG_KEYS, "source", "actor_kind", "actor_name", "trust", "embedding_model", "metadata_extraction_failed", "client_key", "evidence"]);
const TICKET_META = new Set<string>(TICKET_META_KEYS);
const SCALAR_META = new Set<string>(META_SCALAR_KEYS);

/** A string jsonb holds as itself: no NUL, which it refuses, and no lone surrogate, which JSON.stringify writes as an escape it refuses. */
const storable = (s: string) => !s.includes(String.fromCharCode(0)) && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

/**
 * What is wrong with a caller's metadata value, at `depth` (a key's own value is 1): `too_deep` for an array or object
 * past META_DEPTH_MAX; `bad_text` for a string or an object's key that jsonb cannot hold (a NUL, a lone surrogate) —
 * refused here, rather than fail the write after the model calls; `bad_number` for a number JSON cannot carry (`1e400`
 * parses to Infinity, which would be stored as null); `bad_value` for anything else JSON does not carry as itself.
 */
function valueProblem(v: unknown, depth: number): MetadataProblem | null {
  if (v === null || typeof v === "boolean") return null;
  if (typeof v === "number") return Number.isFinite(v) ? null : "bad_number";
  if (typeof v === "string") return storable(v) ? null : "bad_text";
  if (typeof v !== "object") return "bad_value";
  if (depth > META_DEPTH_MAX) return "too_deep";
  for (const [name, x] of Object.entries(v)) {
    if (!Array.isArray(v) && !storable(name)) return "bad_text";
    const problem = valueProblem(x, depth + 1);
    if (problem) return problem;
  }
  return null;
}

/**
 * update_thought's `metadata_patch` as jsonb will take it (SMD-2534): the refusal for a string or an object's key, at
 * any depth, that it cannot hold (a NUL, a lone surrogate) — `key` the top-level key whose value holds it, or null. A
 * patch's keys are held to no shape, so a key is named only when it has the shape a metadata key is named by
 * (META_KEY_RE: 2–40 lower-case letters, digits and underscores); any other, the bad text itself among them, is the
 * caller's raw input, which a refusal's facts leave out (refusal.ts's FACTS, as for `bad_key`). The patch's keys and
 * values are otherwise the caller's, as before; the cast raised these as a fault. Walked without recursion, since the
 * patch's depth is the caller's too.
 */
function patchTextProblem(patch: Record<string, unknown>): Refusal | null {
  const at = (key: string): Refusal => ({ code: "REFUSED_METADATA_SHAPE", retryable: false, problem: "bad_text", ...(META_KEY_RE.test(key) ? { key } : {}) });
  for (const [key, value] of Object.entries(patch)) {
    if (!storable(key)) return at(key);
    const stack: unknown[] = [value];
    while (stack.length) {
      const v = stack.pop();
      if (typeof v === "string" && !storable(v)) return at(key);
      if (v === null || typeof v !== "object") continue;
      for (const [name, x] of Object.entries(v)) {
        if (!Array.isArray(v) && !storable(name)) return at(key);
        stack.push(x);
      }
    }
  }
  return null;
}

/**
 * The refusal for a bad `metadata` argument, or null when it is clean (or absent). Checked before the model calls, as
 * the other shape refusals are. `kind` is a word as a key is; any other key the brain reads (META_SCALAR_KEYS) a
 * string, number or boolean of at most META_VALUE_MAX UTF-16 units; any other key any JSON value within the depth, and
 * the whole within META_BYTES_MAX bytes as compact UTF-8 JSON (SMD-4769: a REST client's structured report in one
 * write). The bound is this capture's: a write key's re-capture of a text merges these keys onto the row's (080), as
 * it always has.
 */
function metadataProblem(metadata: Record<string, unknown> | undefined, reader: boolean, plugins: readonly string[], plugin: string | undefined): Refusal | null {
  if (metadata === undefined) return null;
  const at = (problem: MetadataProblem, rest: { key?: string; count?: number; length?: number; plugin?: string } = {}): Refusal => ({ code: "REFUSED_METADATA_SHAPE", retryable: false, problem, ...rest });
  const keys = Object.keys(metadata);
  if (keys.length > META_KEYS_MAX) return at("too_many_keys", { count: keys.length });
  for (const k of keys) {
    if (!META_KEY_RE.test(k)) return at("bad_key", { key: k });
    if (RESERVED_META.has(k)) return at("reserved_key", { key: k });
    if (!reader && TICKET_META.has(k)) return at("ticket_key", { key: k });
    const v = metadata[k];
    const owner = labelOwner(plugins, k, v, plugin);
    if (owner !== undefined) return at("plugin_key", { key: k, plugin: owner });
    if (SCALAR_META.has(k)) {
      // `kind`'s own rule first, over the type and the length: a kind is a word, so a number, a list or one of 41 to 200
      // characters was told another key's rule and then refused by this one (review passes 2, 3).
      if (k === "kind" && (typeof v !== "string" || !META_KEY_RE.test(v))) return at("bad_kind", { key: k });
      if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") return at("bad_value", { key: k });
      if (typeof v === "string" && v.length > META_VALUE_MAX) return at("value_too_long", { key: k, length: v.length });
    }
    const problem = valueProblem(v, 1);
    if (problem) return at(problem, { key: k });
  }
  const bytes = Buffer.byteLength(JSON.stringify(metadata), "utf8");
  if (bytes > META_BYTES_MAX) return at("too_large", { length: bytes });
  // Nested keys last (review pass 3): walked once the depth and the size are held, never over a body of any size.
  for (const k of keys) {
    const owner = nestedKeyOwner(plugins, metadata[k], plugin);
    if (owner !== undefined) return at("plugin_key", { key: k, plugin: owner });
  }
  return null;
}

/** Whether an id of `ids` names a thought: the store's answer, read once, cased as Postgres hands ids back. */
async function liveIn(store: ThoughtStore, ids: string[]): Promise<(id: string) => boolean> {
  const have = await store.existingIds(ids);
  return (id) => have.has(id.toLowerCase());
}

/**
 * The ids in `ids` that name a thought, or undefined when none does — the one
 * rule for trimming a capture-only key's `derived_from` before the write and
 * again on the retry (thirteenth review pass: it was spelled twice).
 */
async function liveSubset(store: ThoughtStore, ids: string[]): Promise<string[] | undefined> {
  const live = await liveIn(store, ids);
  const kept = ids.filter(live);
  return kept.length ? kept : undefined;
}

/**
 * The audit trail's actor for a write through this core (SMD-1730): the key's
 * name — what the agent was CALLED when it wrote, which a later rename would
 * otherwise erase — the stable id migration 010 resolved it to (absent when
 * the registry could not answer; see agents.ts), the door (046's origin), and
 * who carried it when it was forwarded (SMD-2284, `act`) or the `run` key that
 * made it in a run, with the run's digest (SMD-5501, `run`). One place, so a
 * field added to the actor reaches every write.
 */
export const actorOf = (ctx: Ctx, principal: Principal) => ({ name: principal.name, agentId: principal.agentId, via: ctx.door, ...(principal.act ? { act: principal.act } : {}), ...(principal.run ? { run: principal.run } : {}) });

/** A whole-content embedding that fell back to the head window (embed.ts): what an edit or a capture reply says about it. */
export type HeadWindow = { fellBack: boolean; refused: boolean; error?: string };
const headWindowOf = (e: EmbeddedCapture | undefined): HeadWindow | null =>
  e ? { fellBack: e.wholeContentFellBack === true, refused: e.wholeContentRefused === true, ...(e.wholeContentError ? { error: e.wholeContentError } : {}) } : null;

/** One egress decision as a reply states it (SMD-1903). */
export type GateCall = { allowed: boolean; reason: string };

/**
 * The grounding rule's arguments (SMD-1733, migration 184), as capture_thought and update_thought take them: the
 * write's stance, how its content was obtained (SMD-3895, migration 188), the thoughts it was inferred from, and the
 * override for evidence outside the brain.
 */
type Grounding = { stance?: "stated" | "retrieved" | "inferred"; acquisition?: Acquisition; cites?: string[]; allow_ungrounded?: boolean };
/** How a thought's content was obtained (SMD-3895, migration 188's thought_audit.acquisition). */
export type Acquisition = "observed" | "reported" | "copied" | "inferred" | "unknown";

/**
 * What a write reports of its grounding (SMD-1733): the stance it declared (null where it declared none), how its
 * content was obtained (SMD-3895; null where it declared none), how many thoughts its audit event cites, and whether
 * the override let it through with none.
 */
export type GroundingReport = { stance: "stated" | "retrieved" | "inferred" | null; acquisition: Acquisition | null; restsOn: number; ungrounded: boolean };

/** Whether a write declares its content inferred: by its stance, or by how it was obtained (SMD-3895: one rule, 188). */
const declaresInferred = (g: Grounding) => g.stance === "inferred" || g.acquisition === "inferred";

/**
 * The grounding arguments' shapes and scope, before anything is named or any model call is paid for. `inferred`, cites
 * and the override are a reader's alone (the existence-oracle rule, SMD-1298): an UNGROUNDED or CITES_MISSING answer
 * to a capture-only key would say whether the thoughts it named exist. `stated` and `retrieved` are open to it.
 */
function groundingProblem(g: Grounding, reader: boolean): Refusal | null {
  const badCite = g.cites?.find((c) => !UUID_RE.test(c));
  if (badCite !== undefined) return { code: "REFUSED_CITES_SHAPE", retryable: false, value: badCite };
  if (!reader) {
    if (g.stance === "inferred") return { code: "REFUSED_GROUNDING_SCOPE", retryable: false, argument: "stance" };
    // How it was obtained, inferred, so too (SMD-3895: the maintainer, 2026-12-23); the other four words are open to it.
    if (g.acquisition === "inferred") return { code: "REFUSED_GROUNDING_SCOPE", retryable: false, argument: "acquisition" };
    // An empty cites and the override false declare nothing: no refusal for a capture-only key (review pass 3).
    if (g.cites?.length) return { code: "REFUSED_GROUNDING_SCOPE", retryable: false, argument: "cites" };
    if (g.allow_ungrounded === true) return { code: "REFUSED_GROUNDING_SCOPE", retryable: false, argument: "allow_ungrounded" };
  }
  return null;
}

/**
 * The write event's grounding (SMD-1733): nothing unless the write declares a stance or cites, so a write declaring
 * neither sends what it sent before. A reader's event names, as cites, every thought the write rests on that exists:
 * its `cites` (each must, refused CITES_MISSING by position otherwise), its derived_from and its support record's
 * sources but a contradicting one's — the record is written after the thought, in a write of its own, so its sources
 * ride the event the database checks (migration 184's validate_write_event, which refuses an inferred event with no
 * cites, OB007). An inferred write resting on nothing, and not let through, is refused here, before any model call.
 * A capture-only key's event carries its stance and acquisition alone (groundingProblem refused inferred and the rest).
 * Since 188 (SMD-3895) `acquisition` declares too, and an `inferred` acquisition is held to the rule as an inferred
 * stance is (declaresInferred).
 * `cites` arrives named (an id, else the thought keeping it as its client_key). An empty `cites` declares nothing.
 * An inferred write's derived_from naming no thought is refused DERIVED_FROM_MISSING by position here, before the model
 * calls the write would otherwise pay for first (review pass 1: it read as UNGROUNDED). `self`, the thought the write
 * lands on (an edit's, or the one a re-capture holds), is no ground of its own (review pass 1): a cite, a derived_from
 * entry or a support source naming it is left out.
 */
async function groundingEvent(ctx: Ctx, g: Grounding, reader: boolean, derivedFrom: string[] | undefined, support: SupportRecordInput | undefined, self?: string): Promise<Outcome<{ event: WriteEvent; report: GroundingReport | null } | null>> {
  const declared = g.stance !== undefined || g.acquisition !== undefined;
  if (!declared && !g.cites?.length) return ok(null);
  if (!reader) {
    return ok({
      event: { ...(g.stance !== undefined ? { stance: g.stance } : {}), ...(g.acquisition !== undefined ? { acquisition: g.acquisition } : {}) },
      report: declared ? { stance: g.stance ?? null, acquisition: g.acquisition ?? null, restsOn: 0, ungrounded: false } : null,
    });
  }
  const explicit = (g.cites ?? []).map((c) => c.toLowerCase());
  const sources = (support?.entries ?? []).filter((e) => e.relation !== "contradicts").map((e) => e.source_id.toLowerCase());
  const derived = (derivedFrom ?? []).map((d) => d.toLowerCase());
  const live = await liveIn(await ctx.store(), [...explicit, ...derived, ...sources]);
  const missing = explicit.map((c, i) => (live(c) ? -1 : i)).filter((i) => i >= 0);
  if (missing.length) return refuse({ code: "CITES_MISSING", retryable: false, named: missing.map((i) => ({ position: i, id: (g.cites ?? [])[i] })) });
  // An inferred write's derived_from naming no thought: refused by position here (review pass 1), as it is what grounds
  // the write. Only for inferred (review pass 2): a stated write's derived_from goes on as one declaring nothing does,
  // to the write's own check.
  const derivedMissing = declaresInferred(g) ? derived.map((d, i) => (live(d) ? -1 : i)).filter((i) => i >= 0) : [];
  if (derivedMissing.length) return refuse({ code: "DERIVED_FROM_MISSING", retryable: false, named: derivedMissing.map((i) => ({ position: i, id: (derivedFrom ?? [])[i] })) });
  const own = self?.toLowerCase();
  const restsOn = [...new Set([...explicit, ...derived.filter(live), ...sources.filter(live)])].filter((id) => id !== own);
  // Cites with no stance that all name the write's own thought declare nothing (review pass 2: the reply said "resting
  // on 0 thoughts" of a write that sent no event).
  if (!declared && restsOn.length === 0) return ok(null);
  const ungrounded = declaresInferred(g) && restsOn.length === 0;
  // The support sources named that are no thought, said with UNGROUNDED where nothing else grounds it (review
  // pass 1: the caller was steered to the override when the fix is a stale id). A reader's alone, as the record's
  // own refusal is.
  const sourcesMissing = [...new Set(sources.filter((src) => !live(src)))];
  if (ungrounded && g.allow_ungrounded !== true) return refuse({ code: "UNGROUNDED", retryable: false, ...(sourcesMissing.length ? { sourcesMissing } : {}) });
  return ok({
    event: groundingEventOf(g, restsOn),
    report: { stance: g.stance ?? null, acquisition: g.acquisition ?? null, restsOn: restsOn.length, ungrounded },
  });
}

/**
 * The write event a grounding declares (SMD-1733): its stance and acquisition (SMD-3895), what it rests on, and the override as the caller sent
 * it (review pass 1: the core had set it itself whenever it let an ungrounded write through, so the database's rule
 * checked nothing the core had not). Exported for the suite's row holding that (review pass 2).
 */
export function groundingEventOf(g: Pick<Grounding, "stance" | "acquisition" | "allow_ungrounded">, restsOn: string[]): WriteEvent {
  return { ...(g.stance !== undefined ? { stance: g.stance } : {}), ...(g.acquisition !== undefined ? { acquisition: g.acquisition } : {}), ...(restsOn.length ? { cites: restsOn } : {}), ...(g.allow_ungrounded === true ? { allow_ungrounded: true } : {}) };
}

/**
 * The database's grounding refusals (migration 184) as values, for the race the check above cannot close: a thought
 * the event names deleted between the check and the write. OB007 is the rule's (UNGROUNDED); validate_write_event's
 * cites rule raises "event.cites references a thought that does not exist" (named: none, as the race's thought is
 * no longer one to name). Null for any other error.
 */
function groundingRaised(e: unknown): Refusal | null {
  if (sqlState(e) === "OB007") return { code: "UNGROUNDED", retryable: false };
  if (/event\.cites references a thought that does not exist/.test(String((e as Error)?.message ?? e))) {
    return { code: "CITES_MISSING", retryable: false, named: [] };
  }
  return null;
}

/**
 * What a capture did, as its reply states it. `existed` and the re-capture's
 * pointers are the reader's only: a key that cannot read is not told whether
 * the text was already a thought, nor what it points at (SMD-1298, the
 * existence-oracle rule).
 */
export type Captured = {
  id: string;
  /** Whether the text was already a thought (035); absent for a key that cannot read, or a database before 035. */
  existed?: boolean;
  /** Whether the caller can read — what a note may say about the row. */
  reader: boolean;
  /** The extractor's tags (or the refusal marker), as stored. */
  tags: Record<string, unknown>;
  embeddings: GateCall;
  chat: GateCall & { base: string };
  chunks: number;
  contextFailures: number;
  headWindow: HeadWindow | null;
  /** A re-capture that named pointers it could not write (035): what was named, and what stands. Reader only. */
  recapture: { derivedNamed: boolean; given?: string; current: string | null } | null;
  /** What the re-capture did to a capture-only key's label (090, SMD-2898). Reader only, on a re-capture; absent before 090. */
  label?: RecaptureLabel;
  /**
   * The embedding call was made and the provider did not answer (SMD-2888):
   * providerDown's word and words, and the endpoint dialled. The thought
   * landed without its vector, as a refused call's does. Absent otherwise.
   */
  vectorFailed?: { reason: string; detail: string; base: string };
  /**
   * What became of a `client_key` (SMD-3314): `matched` — a thought already
   * had it as its id or its key, and is returned with nothing written;
   * `recaptured` — that thought holds this very text, so this was a
   * re-capture of it, merged as any is (080), the key not sent again;
   * `recorded` — the row keeps it; `held` — the text's row keeps another key
   * (`heldKey`) and keeps it, so this one names nothing. Absent without a key.
   */
  keyed?: "matched" | "recaptured" | "recorded" | "held";
  heldKey?: string;
  /**
   * The support record's write (SMD-3896 PR 2, migration 173), made after the thought's in a write of its own:
   * record_support's answer — written, replaced or unchanged, or refused — or the server's UNAVAILABLE where it gave
   * none this server reads, the thought standing either way. Null when the capture sent no `support`, and when a
   * client_key matched a thought holding other text, which writes nothing.
   */
  support: SupportWrite | null;
  /**
   * The upstream entries' write (SMD-3895 PR 2, migration 190), made after the thought's in a write of its own, as the
   * support record's: record_thought_upstreams's answer, or the server's UNAVAILABLE, the thought standing either way.
   * Null when the capture sent no `upstreams`, and when a client_key matched a thought holding other text.
   */
  upstreams: UpstreamsWrite | null;
  /** The stance the capture declared and how many thoughts it cites (SMD-1733); absent when it declared none. */
  grounding?: GroundingReport;
  /** What became of the valid window the capture stated (SMD-2011 PR 3); absent when it stated none. */
  window?: CapturedWindow;
};

/**
 * A keyed capture whose key names a thought already (SMD-3314): that thought,
 * as a re-capture that wrote nothing and made no model call.
 */
function keyMatched(id: string, chatBase: string): Captured {
  const reason = "the client_key names a thought already, so nothing was written";
  return {
    id, existed: true, reader: true, tags: {},
    embeddings: { allowed: false, reason }, chat: { allowed: false, reason, base: chatBase },
    chunks: 0, contextFailures: 0, headWindow: null, recapture: null, keyed: "matched", support: null, upstreams: null,
  };
}

/**
 * The longest a capture's model calls may run under these settings, in
 * seconds (SMD-2768): the embedding, the metadata extraction and the genre
 * tier run at once (capture's Promise.all), each provider call bounded by
 * OB1_LLM_TIMEOUT and the tier's by its own deadline. With OB1_CHUNK_CONTEXT
 * on, a long text's windows are blurbed before they are embedded: two rounds.
 * What a webhook's delivery-id lease is sized from (plugin-sdk.ts's onceById).
 */
export function captureCallSeconds(cfg: Pick<EmbedConfig, "timeoutMs" | "chunkContext">, jev: Pick<JevConfig, "timeoutMs"> | null): number {
  const rounds = cfg.chunkContext ? 2 : 1;
  return Math.max(rounds * cfg.timeoutMs, jev ? requestTimeoutMs(jev, 1) : 0) / 1000;
}

export async function capture(ctx: Ctx, principal: Principal, { content, derived_from, supersedes, source, trust, metadata: clientMetadata, client_key, support, upstreams, derived_from_versions, stance, acquisition, cites, allow_ungrounded, valid_from, valid_until }: Input<"capture_thought">, opts: { plugin?: string } = {}): Promise<Outcome<Captured>> {
  // What a key that cannot read is told and allowed — decided once here
  // and read below, in the catch too (fifth review pass: six scattered
  // canRead tests; sixth: one survived in the catch).
  const reader = canRead(principal);
  try {
    // The row's origin label: the caller's, else the one every capture
    // through this tool carried before `source` existed (SMD-1298).
    const origin = source ?? "mcp";
    // The shape before the two model calls, in the tool's words — as
    // update_thought's `supersedes` is refused (032). upsert_thought would
    // raise on it after the embedding and the metadata were already paid for.
    if (supersedes !== undefined && !UUID_RE.test(supersedes)) return refuse({ code: "REFUSED_SUPERSEDES_SHAPE", retryable: false, value: supersedes, orNull: false });
    // derived_from's SHAPE likewise (fourth review pass): a non-id element
    // paid both model calls before validate_derived_from refused it.
    // Existence stays the write's. Every malformed entry's index is named
    // (SMD-2470), so the session hook drops those alone and keeps its other
    // sources: a shape says nothing of whether a thought exists, so every key
    // is told it. `value` is the first, which the text quotes.
    const badDerived = derived_from?.flatMap((d, i) => (UUID_RE.test(d) ? [] : [i])) ?? [];
    if (derived_from && badDerived.length) return refuse({ code: "REFUSED_DERIVED_FROM_SHAPE", retryable: false, value: derived_from[badDerived[0]], positions: badDerived });
    // A caller `metadata` key that names a server-owned one, or a bad shape,
    // is refused BEFORE the two model calls are paid for (SMD-2014), as the
    // pointer shapes above are.
    const badMetadata = metadataProblem(clientMetadata, reader, ctx.pluginNames, opts.plugin);
    if (badMetadata) return refuse(badMetadata);
    // The board's own label, which its importers write through the store (SMD-3600), after the metadata's refusals;
    // and a plugin's name, which only its own ctx.call writes (SMD-5384).
    if (IMPORTER_SOURCES.has(origin)) return refuse({ code: "REFUSED_SOURCE_RESERVED", retryable: false, source: origin });
    const sourcePlugin = sourceOwner(ctx.pluginNames, origin, opts.plugin);
    if (sourcePlugin !== undefined) return refuse({ code: "REFUSED_SOURCE_RESERVED", retryable: false, source: origin, plugin: sourcePlugin });
    // The client's idempotency key (SMD-3314): a key that can read only, as
    // the reply to a key that names a thought already would tell a
    // capture-only key whether an id exists (SMD-1298's rule).
    let clientKey: string | undefined;
    if (client_key !== undefined) {
      if (!reader) return refuse({ code: "REFUSED_CLIENT_KEY_SCOPE", retryable: false });
      if (!UUID_RE.test(client_key)) return refuse({ code: "REFUSED_CLIENT_KEY_SHAPE", retryable: false, value: client_key });
      clientKey = client_key.toLowerCase();
    }
    // A support record (SMD-3896 PR 2): a key that can read only, as client_key above — record_support's answers
    // (SOURCE_NOT_FOUND, SOURCE_MOVED…) would tell a capture-only key whether a thought exists (the maintainer,
    // 2026-12-18). Refused before any model call, so nothing is written. Its derived_from stays open to it, trimmed.
    if (support !== undefined && !reader) return refuse({ code: "REFUSED_SUPPORT_SCOPE", retryable: false });
    // Upstream entries (SMD-3895 PR 2): open to a capture-only key, its entries asserted, but for the kinds
    // upstreamsScope names. Refused before any model call, so nothing is written.
    const upstreamsBad = upstreamsScope(upstreams, reader);
    if (upstreamsBad) return refuse(upstreamsBad);
    // The grounding arguments' shapes and scope (SMD-1733), before any name is read or model call paid for.
    const groundingBad = groundingProblem({ stance, acquisition, cites, allow_ungrounded }, reader);
    if (groundingBad) return refuse(groundingBad);
    // The window it states (SMD-2011 PR 3): the two ends' order, before any model call.
    const stated = windowEvent({ valid_from, valid_until });
    if (!stated.ok) return refuse(stated.refusal);
    // The versions of derived_from's sources the caller read (SMD-5645 PR 1): its own arguments, checked before any
    // model call, so nothing of the brain is said. Not beside `support`, which names a record whole; each a source
    // derived_from names, as sent (an id or, for a reader, a client_key), case aside.
    // Two versions for one name, its case aside, are refused: one would be dropped unsaid (review pass 1).
    let versionsSent: Map<string, string> | undefined;
    if (derived_from_versions !== undefined) {
      versionsSent = new Map();
      for (const [name, fp] of Object.entries(derived_from_versions)) {
        const key = name.trim().toLowerCase(), had = versionsSent.get(key);
        if (had !== undefined && had !== fp) return refuse({ code: "REFUSED_DERIVED_VERSIONS", retryable: false, reason: "two_versions", value: key });
        versionsSent.set(key, fp);
      }
    }
    if (versionsSent) {
      if (support !== undefined) return refuse({ code: "REFUSED_DERIVED_VERSIONS", retryable: false, reason: "with_support" });
      const sentNames = new Set((derived_from ?? []).map((d) => d.trim().toLowerCase()));
      const stray = [...versionsSent.keys()].find((n) => !sentNames.has(n));
      if (stray !== undefined) return refuse({ code: "REFUSED_DERIVED_VERSIONS", retryable: false, reason: "not_in_derived_from", value: stray });
    }
    // A reader's names resolve on this brain (SMD-3314): the thought with
    // that id, else the one keeping it as its client_key — so a write copied
    // from another brain names its thoughts as that brain did. One read for
    // the key and every pointer, before the model calls are paid for; a name
    // that resolves to nothing goes on as given, to be refused as before.
    // A key naming a thought that holds this very text is a re-capture of it:
    // it goes on as one, without the key, so the copy takes what the first
    // brain's re-capture merged (080) rather than nothing (review pass 1).
    // A support record's sources are named so too (SMD-3896 PR 2, review pass 1), as derived_from's are: only a
    // reader sends one (refused above otherwise).
    let recaptureOfKeyed = false;
    if (reader && (clientKey !== undefined || supersedes !== undefined || derived_from?.length || support !== undefined || cites?.length)) {
      const store = await ctx.store();
      const named = await store.thoughtsNamed([...(clientKey ? [clientKey] : []), ...(supersedes !== undefined ? [supersedes] : []), ...(derived_from ?? []), ...(support?.entries.map((e) => e.source_id) ?? []), ...(cites ?? [])]);
      // The record's sources named first, and its once-in-a-set rule asked again on the names (review pass 2): an id and
      // a client_key can name one thought, which the schema could not see. Refused before anything is written.
      if (support) {
        support = sourcesNamed(support, named);
        const twice = supportTwice(support);
        if (twice) return refuse(twice);
      }
      const matched = clientKey !== undefined ? named.get(clientKey) : undefined;
      if (matched) {
        if ((await store.keyAtText(content))?.id !== matched) return ok(keyMatched(matched, ctx.embedConfig().chat.base));
        recaptureOfKeyed = true;
      }
      if (supersedes !== undefined) supersedes = named.get(supersedes.toLowerCase()) ?? supersedes;
      if (derived_from) {
        // A version given by a source's name follows the name to the thought it names (SMD-5645 PR 1).
        // Two names of one thought given two versions are refused, as support's twice-named source is (review pass 1).
        if (versionsSent) for (const d of derived_from) {
          const to = named.get(d.toLowerCase())?.toLowerCase(), fp = versionsSent.get(d.toLowerCase());
          if (!to || fp === undefined || to === d.toLowerCase()) continue;
          const had = versionsSent.get(to);
          if (had !== undefined && had !== fp) return refuse({ code: "REFUSED_DERIVED_VERSIONS", retryable: false, reason: "two_versions", value: to });
          versionsSent.set(to, fp);
        }
        derived_from = derived_from.map((d) => named.get(d.toLowerCase()) ?? d);
      }
      // The grounding's cites so too (SMD-1733): a name that is neither goes on as given, to be refused CITES_MISSING.
      if (cites) cites = cites.map((c) => named.get(c.toLowerCase()) ?? c);
    }
    // A capture-only key's provenance is trimmed to the ids that exist
    // BEFORE the write, and the reply says nothing of it — not which
    // (third review pass: positions were an existence oracle on a key that
    // cannot read) and not how many (eighth: with one id sent, the count
    // was the answer). A reader is refused with positions and ids, and can
    // look. A summary with its live sources beats a refusal over one
    // deleted thought; the row's derived_from says what was recorded.
    let derivedFrom = derived_from;
    if (derivedFrom?.length && !reader) derivedFrom = await liveSubset(await ctx.store(), derivedFrom);
    // The write event's grounding (SMD-1733): what the capture rests on, and an inferred one resting on nothing
    // refused here, before the two model calls are paid for. A re-capture lands on the thought holding this text,
    // which is no ground of its own (review pass 1): asked only of a reader declaring a stance or cites, whose reply
    // says whether the text existed anyway.
    const recapturedOf = reader && (stance !== undefined || acquisition !== undefined || cites?.length) ? (await (await ctx.store()).keyAtText(content))?.id : undefined;
    const grounded = await groundingEvent(ctx, { stance, acquisition, cites, allow_ungrounded }, reader, derivedFrom, support, recapturedOf);
    if (!grounded.ok) return grounded;
    // A capture-only key may replace only what it captured itself (SMD-1298,
    // first review pass): `supersedes` marks the target superseded in every
    // search result — an alteration of a thought the key did not write, the
    // one thing the scope promises it cannot do. Ownership is the target's
    // capture audit row (008/010) carrying this key's agent id, the thought
    // still standing, and no other key or board-sync having taken it since
    // (migration 082, SMD-2638). A pointer that is not provably so is dropped
    // before the write, and the reply says nothing of it, as derived_from's
    // trim above (SMD-2473): any answer that differed by target told a key
    // that cannot read something it may not know — whether an id exists,
    // was deleted, or is another key's, and, through a re-capture's id,
    // whether a text was already in the brain. The row's supersedes says
    // what was recorded. No ownership by name: a row written without an id
    // (the registry away at the write) could be claimed by a later key
    // minted under the same name. (An attributed row follows the name the
    // registry's way — 010 maps a known label with a new digest to the same
    // agent, a rotation — which is that design's, not this check's.)
    let pointer = supersedes;
    if (supersedes !== undefined && !reader && principal.agentId === undefined) {
      // This key's id is not to hand, so no pointer of its is provable. Asked
      // before the target is read, so the answer is the same for every target:
      // a retry while the registry may answer, else the pointer goes.
      if (principal.agentUnresolved === "unreachable") return refuse({ code: "SUPERSEDES_UNJUDGED", retryable: true, cause: "registry_away" });
      pointer = undefined;
    } else if (supersedes !== undefined && !reader) {
      let writer: Awaited<ReturnType<ThoughtStore["captureActorOf"]>>;
      let present: boolean;
      let taken: boolean;
      try {
        // All three reads for every target, so no cell is a query shorter.
        const store = await ctx.store();
        const target = supersedes;
        [writer, present, taken] = await Promise.all([
          store.captureActorOf(target),
          liveIn(store, [target]).then((live) => live(target)),
          store.takenFromCapturer(target),
        ]);
      } catch (e) {
        // The reads need SELECT on thought_audit and thoughts — the `server` grant group,
        // soft like the rest of it (second review pass: the capture group
        // holds INSERT alone). Refuse THIS pointer, name the grant, and let
        // the capture proceed without it on the caller's retry.
        // An ERROR of the server's, not a refusal of the request as shaped:
        // a caller keeps the pointer and tries again once the grant is
        // there (fifth review pass: "Refused:" made the hook drop it, and
        // the hook told the two apart by the sentence's wording).
        const why = String((e as Error).message ?? e).slice(0, 120);
        // The grant remedy only for a privilege error (42501, read by faultCode:
        // `errno`, where Bun's SQL puts the SQLSTATE, else `code`); a dropped
        // connection or a timeout gets the store's own words, since `--grant`
        // would change nothing there (sixth review pass).
        const noPrivilege = faultCode(e) === "42501" || /permission denied/i.test(why);
        return refuse({ code: "SUPERSEDES_UNJUDGED", retryable: true, cause: "check_failed", detail: why, noPrivilege });
      }
      // The audit row outlives a delete: a deleted thought of this key's
      // passes on it, and `present` drops it like the rest (SMD-2473 case 2;
      // it reached the self-FK and answered as no other target did).
      // Spelled whole, not leaning on the branch above for principal.agentId:
      // a row with no capture audit row, or one without an id, is never owned.
      // Nor is one another key or board-sync has since taken (SMD-2638): a
      // write key's capture of the same text lands on the row, and board-sync
      // adopts it in place, so capturing a text first does not keep it this
      // key's; nor does one a reviewer's accept or another key's pointer put
      // over a thought this key did not capture, through any number of
      // links (092, SMD-2708). takenFromCapturer reads 082's log and 092's
      // chain, and the lapse clears a pointer this key wrote before the
      // taking.
      const own = present && writer !== null && writer.agentId !== null && writer.agentId === principal.agentId && !taken;
      if (!own) pointer = undefined;
    }
    // A text the brain forgot (SMD-1723 PR 2) is refused here, before the
    // embedding and the metadata are paid for, so the model provider never
    // sees it again. The write's refusal trigger (139) stays the authority:
    // its OB005 is caught below.
    const forgottenAt = await (await ctx.store()).textForgottenAt(content);
    if (forgottenAt !== null) return refuse(forgottenText(forgottenAt, reader));
    // What may leave the box (SMD-1903): asked once, for both calls, and
    // only the allowed ones are made — a refused capture costs no request
    // and lands all the same, without the vector or the tags the refused
    // call would have produced, with the decision on its audit row.
    const cfg = ctx.embedConfig();
    // Gated on `actor` (the key, proven) and `marker` (the text), NOT
    // `source`: a capture's `source` is the caller's claim, so the subject
    // carries none and no `source:` term can match this call — re-adding it
    // here reopens the dodge (SMD-1941; egress.ts EGRESS_UNITS). The row
    // still RECORDS the label below, for the passes and the per-source weight.
    const subject: EgressSubject = { kind: "capture", actor: principal.name, content };
    const gate = decideCalls(subject, cfg, cfg.egress);
    // Independent of each other, so they overlap. The genre classifier reads
    // the caller's metadata (a `source:linear`/arXiv pre-signal) and, only
    // when the tier is configured, the content — never the extractor's tags,
    // so it need not wait for extractMetadata (SMD-2323). Its own egress is
    // the tier's, so it runs regardless of the capture's chat gate; a tier
    // outage falls back to `other` inside the classifier, never here.
    // A provider that did not answer the embedding call (refused, timed out,
    // 5xx) lands the thought without its vector, as a refused call does,
    // rather than losing it: the capture is the one write whose text may
    // exist nowhere else (SMD-2888). A width mismatch still fails the
    // capture, so a misconfigured brain says so.
    let vectorFailed: { reason: string; detail: string } | undefined;
    // The provider's other answers (a credential refused, a model not there, a redirect, a 2xx that is not JSON or holds
    // no embedding) refuse the capture, coded and final, where they reached the caller as STORE_UNAVAILABLE (SMD-2892).
    let providerRefused: EmbeddingProviderError | undefined;
    // The provider's state, as every embedding call tells it (SMD-2890).
    const embedStarted = performance.now();
    // The capture's own day, from which the inference resolves a due phrase (SMD-3670).
    const capturedAt = new Date();
    // Its own promise, so a sibling's throw (a chat call's runtime error) still waits for it and the provider's coded
    // refusal is answered, not the sibling's raw fault (SMD-2892 review pass 1).
    const embedding = gate.embeddings.allowed
      ? ctx.embedder.embedCapture(content, subject).then((v) => {
          heardFrom(ctx.providerHealth, embedStarted);
          return v;
        }, (e: unknown) => {
          const down = providerDown(e);
          if (!down) {
            heardFrom(ctx.providerHealth, embedStarted, e);
            providerRefused = embeddingProviderError(e, cfg.embeddings, reader) ?? undefined;
            if (!providerRefused) throw e;
            console.error(`capture: the embedding provider at ${shownBase(cfg.embeddings)} refused the capture's embedding: ${providerLogWords(e, cfg.embeddings)}`);
            // Thrown, so the capture is refused at once rather than after the chat calls beside it (review pass 2: it
            // waited out the tags' and the priority's calls, which run on regardless, as they did before).
            throw providerRefused;
          }
          console.error(`capture: the embedding provider at ${cfg.embeddings.base} was unavailable: ${down.detail}; saved without a vector`);
          heardFrom(ctx.providerHealth, embedStarted, e);
          vectorFailed = down;
          return undefined;
        })
      : Promise.resolve(undefined);
    const gathered = Promise.all([
      embedding,
      // A chat provider that did not answer at the socket (extractMetadata
      // throws the runtime's error, so board-sync retries the item) is the
      // marker alone here: with one provider down, this call fails beside the
      // embedding's, and the capture lands all the same (SMD-2888).
      gate.chat.allowed
        ? extractMetadata(content, subject, cfg).catch((e: unknown) => {
            const down = providerDown(e);
            if (!down) throw e;
            console.error(`capture: the chat provider at ${cfg.chat.base} was unavailable: ${down.detail}`);
            return metadataUnavailable(down.reason);
          })
        : Promise.resolve(metadataRefused()),
      // The genre classifier (SMD-2323): a deterministic pre-signal over the
      // metadata first, then the typed-decision tier when OB1_JEV_BASE_URL names
      // one — opt-in and null-by-default, so a capture pays nothing for it unless
      // the tier is configured.
      classifyGenre(content, { ...clientMetadata, source: origin }, resolveJevConfig(ctx.env()), subject),
      // The priority and due time the text states (SMD-3670): opt-in (OB1_INFER_PRIORITY) and on the chat gate's terms,
      // as the tags' call is. For a key that can read, asked only of a text no thought holds yet: a re-capture states
      // nothing (stateInferred runs for a fresh row alone), so its call would be spent for nothing (review pass 1). A
      // key that cannot read is asked either way: the call's time would tell it whether a text exists, which the
      // capture never tells such a key (review pass 2). A text that lands between this read and the write is the rare
      // case paying one call for nothing. It never fails the capture: a failed read asks anyway, and the runtime's own
      // error is logged here and states nothing.
      cfg.inferPriority && gate.chat.allowed
        ? ctx.store()
            .then((store) => (reader ? store.keyAtText(content) : null))
            .then((held) => held !== null, () => false)
            .then((held) => (held ? null : inferPriority(content, capturedAt, subject, cfg)))
            .catch((e: unknown) => {
              console.error(`capture: the priority was not inferred: ${(e as Error)?.message ?? e}`);
              return null;
            })
        : Promise.resolve(null),
    ]);
    let settled: Awaited<typeof gathered>;
    try {
      settled = await gathered;
    } catch (e) {
      // The provider's refusal (thrown above), or a sibling's throw before the embedding settled: either way the
      // provider's verdict, when it refused, is the answer.
      await embedding.catch(() => {});
      if (providerRefused) return refuse(providerRefused);
      throw e;
    }
    const [embedded, metadata, genre, inferred] = settled;
    const chunks = embedded?.chunks ?? [];
    const contextFailures = embedded?.contextFailures ?? 0;

    // The caller's keys UNDER the server's: the extractor's tags and the
    // origin label win over anything a caller sent by the same name (the
    // shape check above has already refused a reserved key outright, so this
    // only orders the rest), and `summary_model` and its like survive
    // (SMD-2014).
    // `genre` last, over both spreads: the classifier already honours a valid
    // caller-supplied genre (its pre-signal returns it), so placing the
    // classified value here lets that one round-trip while a bogus one is
    // overwritten by the classification (SMD-2323).
    // The key, on the row this capture lands on (SMD-3314): a text already
    // captured is merged into its row (080), and a row keeping another key
    // keeps it — two brains' ids for one text cannot both name it, and the
    // first stands — so this one is not sent, and the reply says so.
    let keyed: "recorded" | "held" | "recaptured" | undefined;
    let heldKey: string | undefined;
    if (recaptureOfKeyed) keyed = "recaptured";
    else if (clientKey !== undefined) {
      const row = await (await ctx.store()).keyAtText(content);
      // A key a caller's metadata set before 112 reserved it may be any text:
      // said only when it is a key's shape.
      if (row?.clientKey && row.clientKey.toLowerCase() !== clientKey) { keyed = "held"; if (UUID_RE.test(row.clientKey)) heldKey = row.clientKey.toLowerCase(); }
      else keyed = "recorded";
    }
    // Built per attempt: a retry below may go without the key.
    const payloadOf = () => ({ metadata: { ...clientMetadata, ...metadata, source: origin, genre: genre.genre, ...(keyed === "recorded" ? { client_key: clientKey } : {}) } });

    // Atomicity is the store's: it writes content, metadata and vector in one
    // statement, so a row is never committed without the embedding it was
    // given.
    // A source deleted between the trim above and this write — the one path
    // left to 025's refusal for a key that cannot read — is met by trimming
    // once more and writing again, so the summary keeps its live sources;
    // the refusal that reaches such a key names no position, and the hook
    // could only drop the whole list (twelfth review pass). A reader is
    // refused as before, with positions, and decides. The same for the
    // pointer: its own thought deleted between the check and the write meets
    // the self-FK, and the write goes again without it, so the race answers
    // as the check would have (SMD-2473).
    const store = await ctx.store();
    const captureArgs = {
      content,
      chunks,
      // 061: what this capture derived and how — the windows' split and
      // the extractor's model, prompt version and hash — recorded with
      // the write (SMD-1731). Nothing when it made no windows and the
      // extraction failed or was refused: a caller's tags are not a
      // derivation.
      lineage: captureLineage(cfg, embedded, metadata),
      // The audit trail's actor (actorOf); the row's source is its own
      // metadata.source, "mcp" above, which the trigger reads itself (SMD-1730).
      actor: {
        ...actorOf(ctx, principal),
        // The gate's decisions for this write, on the audit row (SMD-1903);
        // absent when both endpoints are declared local and nothing was judged.
        ...(gate.record ? { egress: gate.record } : {}),
        // Why an allowed embedding call left no vector (SMD-2888): beside
        // the gate's record, so the audit row says which of the two it was.
        ...(vectorFailed ? { vectorFailed: vectorFailed.reason } : {}),
        // A key that cannot read, said on its capture row: 082's lapse clears
        // a pointer such a key wrote once another key takes the thought it
        // points at; a write key's pointer it leaves (SMD-2638).
        ...(reader ? {} : { scope: "capture" as const }),
      },
      // NULL when the gate refused the embedding call, or the provider did
      // not answer it: the row lands with its text and fingerprint and no
      // vector, as the reply says.
      embedding: embedded?.embedding ?? null,
      // The model this vector came from, recorded on the row (021) — the
      // one the embedder used, not the one ob1_config records: they differ
      // exactly while a re-embed to another model is under way.
      embeddingModel: embedded?.model,
      // 025's provenance — derived_from and supersedes, if the caller named
      // any — is added per attempt below. upsert_thought validates derived_from
      // and refuses a bad reference, so a malformed value fails the capture
      // with a clear message rather than storing a lie.
      // SMD-1724: the content's trust as this write declares it — the event's
      // (046), which 073 clamps to the key's kind: a lowering stands, a raise
      // is filed as a claim on the audit row. Absent: the key's trust.
      // SMD-1733: the grounding beside it — the stance, the thoughts it rests on, the override (groundingEvent).
      // SMD-2011 PR 3: and the valid window it states.
      ...(trust !== undefined || grounded.value || statesWindow(stated.event) ? { event: { ...(trust !== undefined ? { trust } : {}), ...(grounded.value?.event ?? {}), ...stated.event } } : {}),
      // A capture-only key alters no thought it did not write (SMD-1298), and
      // a re-capture of text already in the brain lands on that thought's row:
      // "keep" has 080's upsert_thought leave it — no metadata, no source, no
      // event, no updated_at — save a vector the row lacks (SMD-2539). Its own
      // text too: one rule, no ownership read. A write key keeps the merge;
      // it holds update_thought, so the merge grants it nothing.
      ...(reader ? {} : { recapture: "keep" as const }),
    };
    let captured;
    // One mend per pointer kind: the pointer's ends itself (it is gone), and
    // derived_from's is counted on its own — a shared cap spent on two source
    // races let the third attempt meet the self-FK and answer UNKNOWN to a key
    // that cannot read (review pass 1).
    let derivedMended = false;
    // One retry for a keyed capture whose read of the row was overtaken (SMD-3314, review pass 2).
    let keyRaced = false;
    for (;;) {
      try {
        captured = await store.captureThought({ ...captureArgs, payload: payloadOf(), supersedes: pointer, derivedFrom });
        break;
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        // Another capture with this key landed between the read above and
        // this write (112's unique index): that thought, as a match. It holds
        // other text — copies of one text serialise on 033's fingerprint lock
        // and land on one row, never meeting the index. Its holder gone again
        // by the re-read, the write goes once more as read (review pass 2).
        if (clientKey !== undefined && keyed === "recorded" && !keyRaced && /thoughts_client_key_unique/.test(msg)) {
          keyRaced = true;
          const held = (await store.thoughtsNamed([clientKey])).get(clientKey);
          if (held) return ok(keyMatched(held, cfg.chat.base));
          continue;
        }
        // The text's row took another key between the read and this write
        // (112's set-once trigger refused the merge, and its event with it):
        // the capture goes again without the key, as the read would have
        // answered — held, naming the row's key (review pass 2).
        if (clientKey !== undefined && keyed === "recorded" && !keyRaced && /client_key is set once/.test(msg)) {
          keyRaced = true;
          const row = await store.keyAtText(content);
          keyed = "held";
          heldKey = row?.clientKey && UUID_RE.test(row.clientKey) ? row.clientKey.toLowerCase() : undefined;
          continue;
        }
        if (reader) throw e;
        // The pointer's target gone mid-write (the self-FK), or no longer this
        // key's alone by the time the write ran — 082's check at the write,
        // which waits for a taking the reads above could not see (SMD-2638):
        // either way the capture lands without it, as the reads would have.
        if (pointer !== undefined && /thoughts_supersedes_fkey|ob1_check_capture_pointer/.test(msg)) pointer = undefined;
        else if (!derivedMended && derivedFrom?.length && /derived_from references a thought that does not exist/.test(msg)) { derivedMended = true; derivedFrom = await liveSubset(store, derivedFrom); }
        else throw e;
      }
    }

    // Memory utilization (SMD-1719, over 034's log): a capture that names a
    // returned id as its source — `derived_from`, or `supersedes` — is the
    // caller USING a search result in a write, the signal MERIT calls memory
    // utilization and Daemonic Brain's fetch/edit/delete rows cannot carry
    // (they say the caller looked, not that the fact reached a write). A cite
    // row is a pointer the database ACCEPTED: on a fresh row upsert_thought
    // validated every id (a ghost or a loop threw, and nothing reaches
    // here); on a re-capture (`existed`) 035 wrote no pointer and validated
    // none, so nothing is logged — the note below sends the caller to
    // update_thought, which logs the cite when it writes the pointer. The
    // store says `existed: false` only when 035's function answered; a
    // brain without 035 reports nothing, and nothing is logged there
    // either (second review pass: `!== true` had read an absent flag as
    // "fresh" on the one schema where the pointer's fate is unknown).
    if (captured.existed === false) {
      await ctx.logActions(principal, citeRows("capture_thought", { derived_from: derivedFrom, supersedes: pointer }));
    }
    // The extractor's action items as proposed open items (SMD-3665 PR 3a), for a thought this capture wrote: a
    // re-capture's extraction may word them otherwise, and its first capture proposed them already. Never fails the
    // capture. As the cite rows above, only when the store said the row is new (review pass 2: `!== true` read an
    // absent flag as fresh); a thought it could not say is the backfill's. The priority the text states goes on those
    // items, else on the thought (SMD-3670).
    if (captured.existed === false) {
      const proposedItems = await proposeActionItems(ctx, principal, captured.id, metadata as Record<string, unknown>);
      await stateInferred(ctx, principal, captured.id, proposedItems, inferred);
    }
    // The support record (SMD-3896 PR 2), on the thought this capture landed on, new or a re-capture: after the
    // thought's write, in a write of its own (writeSupport). A key that cannot read was refused one above. Without a
    // fingerprint of its own the record names this text's, the one the capture wrote or found (review pass 1): an edit
    // landing between the two writes refuses it THOUGHT_MOVED rather than having it stamped on the edited text.
    const supportWrite = support !== undefined ? await writeSupport(ctx, principal, captured.id, support, "capture_thought", content)
      : versionsSent !== undefined ? await derivedRecord(ctx, principal, captured, derivedFrom, versionsSent, content) : null;
    if (supportWrite) await ctx.logActions(principal, supportWrite.cites);
    // The upstream entries (SMD-3895 PR 2), on the thought this capture landed on, after it, as the record is.
    const upstreamsWrite = upstreams !== undefined ? await writeUpstreams(ctx, principal, captured.id, upstreams, "capture_thought") : null;

    // What a key that cannot read may be told about the row: not whether
    // the text was already a thought, nor what it points at (first review
    // pass — an existence oracle on a capture-only key). The id is returned
    // either way; a hook needs it to supersede its own earlier summary.
    const existed = reader ? captured.existed : undefined;
    // So a capture key's reply is a fresh capture's even where its re-capture
    // wrote nothing (080's 'keep', SMD-2539): the chunk count and the notes
    // below speak of what a capture computed, not of what landed.
    // Migration 035 (SMD-1453): a re-capture writes no provenance, so what was
    // named here and what stands — the row's pointer the store returned beside
    // `existed` — are what the note says.
    const derivedNamed = derivedFrom !== undefined && derivedFrom.length > 0;
    const recapture = existed === true && (derivedNamed || supersedes !== undefined)
      ? { derivedNamed, ...(supersedes !== undefined ? { given: supersedes } : {}), current: captured.supersedes ?? null }
      : null;
    return ok({
      id: captured.id,
      ...(existed === undefined ? {} : { existed }),
      reader,
      tags: metadata as Record<string, unknown>,
      embeddings: { allowed: gate.embeddings.allowed, reason: gate.embeddings.reason },
      chat: { allowed: gate.chat.allowed, reason: gate.chat.reason, base: cfg.chat.base },
      chunks: chunks.length,
      contextFailures,
      headWindow: headWindowOf(embedded),
      recapture,
      // 090 (SMD-2898): the label's fate, under the existence-oracle rule —
      // the stores weigh only a reader's re-capture, and `existed` above is
      // a reader's alone.
      ...(existed === true && captured.label ? { label: captured.label } : {}),
      ...(vectorFailed ? { vectorFailed: { ...vectorFailed, base: cfg.embeddings.base } } : {}),
      ...(keyed ? { keyed } : {}),
      ...(heldKey ? { heldKey } : {}),
      // A capture-only key is told nothing of a record written from derived_from_versions (SMD-5645 PR 1): it is
      // written on a new thought alone, so its outcome would say whether the text was already captured.
      support: support === undefined && !reader ? null : supportWrite?.support ?? null,
      upstreams: upstreamsWrite,
      ...(grounded.value?.report ? { grounding: grounded.value.report } : {}),
      // Whether the window stated is the row's: a reader's alone, as `existed` is (SMD-1298). That the brain is from
      // before 187 is said to any key: it is so of new and held text alike (review pass 2).
      ...(statesWindow(stated.event) ? { window: captured.window === undefined ? { written: null, why: "before_187" as const }
        : reader ? captured.window : { written: null, why: "not_told" as const, from: captured.window.from, until: captured.window.until } } : {}),
    });
  } catch (err: unknown) {
    const msg = (err as Error)?.message ?? "";
    // 184's grounding rule, met by the database after the check above (a source deleted between them).
    const ungroundedRaised = groundingRaised(err);
    if (ungroundedRaised) return refuse(ungroundedRaised);
    // A stated window only Postgres could read (a region's clock).
    const badWindow = windowRaised(err, { valid_from, valid_until });
    if (badWindow) return refuse(badWindow);
    // 139's refusal trigger: a forgotten text the ledger check above did not
    // see (a forget that landed between the two), a refusal and not a fault —
    // it reached the caller as a 500 (SMD-1723 PR 2).
    const raised = forgottenRaised(err);
    if (raised) return refuse(forgottenText(raised.forgottenAt, reader));
    // 025's self-FK is what refuses a reader's first capture whose supersedes
    // names no thought (a key that cannot read has the pointer mended above,
    // and a re-capture writes no pointer, so it never fires there —
    // migration 035). Said as update_thought says it, not as Postgres does
    // (fourth review pass).
    if (/thoughts_supersedes_fkey/.test(msg)) return refuse({ code: "REFUSED_SUPERSEDES_UNKNOWN", retryable: false });
    // Its sibling: validate_derived_from's existence refusal (032), the
    // one provenance refusal that still reached the caller as a raw error
    // (fifth review pass).
    if (/derived_from references a thought that does not exist/.test(msg)) {
      // WHICH ones (second review pass): 025 names the whole list, so the
      // store is asked which exist and the reply names the POSITIONS that
      // do not — what a caller needs to drop exactly those and try again,
      // and nothing it did not send — with the ids beside them for a key
      // that can read. A capture key's list was trimmed before the write
      // (third review pass), so it reaches here only when a source was
      // deleted between the check and the write — and is told no position
      // even then (eighth review pass: the race was the one path that still
      // named one to a key that cannot read).
      const sent = derived_from ?? [];
      let missingAt: number[] = [];
      if (reader) { // a non-reader is told no position, so the store is not asked (tenth review pass)
        try {
          const live = await liveIn(await ctx.store(), sent);
          missingAt = sent.map((d, i) => (live(d) ? -1 : i)).filter((i) => i >= 0);
        } catch { /* the store could not say: the list alone, then */ }
      }
      // The positions are named only to a caller allowed to know a source
      // exists (the existence-oracle rule); a capture key gets the code with
      // none, and so no `positions` beside it (SMD-1978).
      const named = reader && missingAt.length ? missingAt : [];
      return refuse({ code: "DERIVED_FROM_MISSING", retryable: false, named: named.map((i) => ({ position: i, id: sent[i] })) });
    }
    // The store did not answer as itself — down, a missing function, a front
    // returning 401: the MCP layer says STORE_UNAVAILABLE (SMD-1978).
    throw err;
  }
}

/**
 * A support record's sources by name (SMD-3896 PR 2, review pass 1), as a reader's derived_from is named (SMD-3314):
 * the thought with that id, else the one keeping it as its client_key; a name that is neither goes on as given, for
 * record_support to refuse SOURCE_NOT_FOUND. `named` is thoughtsNamed's answer for the record's ids.
 */
function sourcesNamed(record: SupportRecordInput, named: Map<string, string>): SupportRecordInput {
  return { ...record, entries: record.entries.map((e) => ({ ...e, source_id: named.get(e.source_id.toLowerCase()) ?? e.source_id })) };
}

/**
 * The schema's once-in-a-set rule (schemas.ts SUPPORT_INPUT) asked again once the sources are named (review pass 2): an
 * entry naming a thought by its id and another by the client_key it keeps passed the schema, which reads the names as
 * sent, and record_support refused the record BAD_RECORD after the thought was written. Refused as the schema refuses:
 * REFUSED_INPUT, the entry's path and the schema's words, before anything is written. A contradicting source is in no
 * set, so it is named once among those.
 */
function supportTwice(record: SupportRecordInput): Extract<Refusal, { code: "REFUSED_INPUT" }> | null {
  const seen = new Set<string>();
  for (const [i, e] of record.entries.entries()) {
    const key = `${e.source_id.toLowerCase()}/${e.set ?? "none"}`;
    if (seen.has(key)) {
      return { code: "REFUSED_INPUT", retryable: false, issues: [{ path: `support.entries.${i}.source_id`, message: `a source is named once in a set: entry ${i} names it again in ${e.set == null ? "no set" : `set ${e.set}`}, by its id or the client_key it keeps` }] };
    }
    seen.add(key);
  }
  return null;
}

/** The tool a support record is written beside, which names its cites (`<writer>/support`). */
type SupportWriter = "capture_thought" | "update_thought" | "capture_deliverable";

/**
 * A thought's support record (SMD-3896 PR 2, migration 173), written after the thought's own write in a short write of
 * its own (the maintainer, 2026-12-18): a capture stays one statement, and record_support's locks (the supersession
 * advisory lock, then the rows) are never taken inside it. The store sets the key's envelope, its scope stated, so the
 * record's writer is the key; `textWritten`, the text the call's own write wrote, names the record's fingerprint where
 * it names none. record_support's refusals are values beside the write that stands: the thought was written, and the
 * reply says why the record was not. A record the brain wrote names each source as a cite (SMD-1719),
 * `<writer>/support`, as a fresh row's derived_from does: a pointer the database accepted. One unchanged wrote nothing
 * and cites nothing, as a re-capture's derived_from cites nothing. A raise is the caller's: supportAlone's, where the
 * record is the whole call. Beside a write that landed, writeSupport below turns it into a value.
 */
async function recordSupportOf(ctx: Ctx, principal: Principal, thought: string, record: SupportRecordInput, writer: SupportWriter, textWritten?: string) {
  const support = await (await ctx.store()).recordSupport({ thought, record, actor: actorOf(ctx, principal), scope: writerScope(principal), ...(textWritten !== undefined ? { textWritten } : {}) });
  const cites = support.ok && !support.unchanged ? citeRows(writer, { support: record.entries.map((e) => e.source_id) }) : [];
  return { support, cites };
}

/**
 * The support record a capture's derived_from_versions asks for (SMD-5645 PR 1, the maintainer's option 1 of
 * 2026-12-22): written by the server after the capture, under the caller's own key as every record is stamped, on a
 * thought the capture made new, as derived_from is written (035: a re-capture writes no provenance). Every source the
 * row's derived_from holds (a capture-only key's trimmed to those that exist, before the write) in no set (182),
 * relation derived_from, at the version given, or with none at the version it holds now (record_support's rule for an
 * omitted fingerprint), coverage unknown: listed at its version and not judged, as derived_from is read (support
 * records' rows 9 and 17: derived_from means consulted; the maintainer, 2026-12-22). A source that moved since the
 * version given refuses the record (173's SOURCE_MOVED), and none is written: the thought stays read through its
 * derived_from (decision A, changes/smd-5645-pr-1.md). Null where none is written: a re-capture (or a database before
 * 035, which cannot say), no source left, or more than 200 sources once each is named once. The answer is
 * writeSupport's; capture() keeps it from a key that cannot read.
 */
async function derivedRecord(ctx: Ctx, principal: Principal, captured: { id: string; existed?: boolean }, sources: string[] | undefined, versions: Map<string, string>, textWritten: string): Promise<Awaited<ReturnType<typeof writeSupport>> | null> {
  // existed absent (a database before 035) says nothing of whether the row is new: nothing is written.
  // The cap counted once each source is named once (review pass 2: a repeat counted twice past 200 wrote none).
  const distinct = [...new Set((sources ?? []).map((s) => s.toLowerCase()))];
  if (captured.existed !== false || distinct.length === 0 || distinct.length > SUPPORT_ENTRIES_MAX) return null;
  const record: SupportRecordInput = {
    entries: distinct.map((id) => { const fp = versions.get(id); return { source_id: id, relation: "derived_from" as const, set: null, ...(fp !== undefined ? { source_fingerprint: fp } : {}) }; }),
    coverage: "unknown",
  };
  return writeSupport(ctx, principal, captured.id, record, "capture_thought", textWritten);
}

/**
 * The support record beside a write that landed (review pass 1, the maintainer's rule that the thought stands): a
 * raise of the record's write — the store down, a brain before 173, a role without the support group, an answer this
 * server does not read — is the value UNAVAILABLE, not the call's fault. Unturned, it answered a committed capture
 * STORE_UNAVAILABLE and a committed edit FAILED, skipping the edit's log rows, and a client retrying the edit with the
 * same if_unchanged_since was refused a stale read of its own write. The value is supportUnavailable's (support.ts):
 * its reason one of the server's words (SupportFault), retryable for a fault of the store's alone (review pass 2); the
 * error itself goes to the server's log, as other faults beside a write do. capture_deliverable writes its record
 * through here too, after the deliverable is recorded (SMD-3896 PR 3).
 */
export async function writeSupport(ctx: Ctx, principal: Principal, thought: string, record: SupportRecordInput, writer: SupportWriter, textWritten?: string): Promise<{ support: SupportWrite; cites: ReturnType<typeof citeRows> }> {
  try {
    return await recordSupportOf(ctx, principal, thought, record, writer, textWritten);
  } catch (e) {
    console.error(readFailedLine(`${writer}: the support record of thought ${thought} was not written, the thought's own write standing`, e));
    return { support: supportUnavailable(e), cites: [] };
  }
}

/** The tool upstream entries are written beside, named in the server's log when their write raises. */
type UpstreamsWriter = "capture_thought" | "update_thought";

/**
 * The kinds a capture-only key may not name (SMD-3895 PR 2): a thought entry, whose UPSTREAM_NOT_FOUND would say whether
 * a thought exists, and an import entry (the brain's own source row). Null when the key can read or names neither.
 */
function upstreamsScope(upstreams: UpstreamInput[] | undefined, reader: boolean): Extract<Refusal, { code: "REFUSED_UPSTREAMS_SCOPE" }> | null {
  if (reader || !upstreams) return null;
  const named = upstreams.find((u) => UPSTREAM_READER_KINDS.has(u.kind));
  return named ? { code: "REFUSED_UPSTREAMS_SCOPE", retryable: false, kind: named.kind as "thought" | "import" } : null;
}

/**
 * A thought's upstream entries (SMD-3895 PR 2, migration 190), written after the thought's own write in a short write
 * of its own (the maintainer, 2026-12-29), as a support record is: the key's envelope with its scope, so the entries'
 * writer is the key and its set the one replaced. Beside a write that landed, a raise is the value UNAVAILABLE
 * (upstreamsUnavailable: the server's word, retryable for a store's fault alone), the error itself in the server's log.
 */
async function writeUpstreams(ctx: Ctx, principal: Principal, thought: string, entries: UpstreamInput[], writer: UpstreamsWriter): Promise<UpstreamsWrite> {
  try {
    return await (await ctx.store()).recordUpstreams({ thought, entries, actor: actorOf(ctx, principal), scope: writerScope(principal) });
  } catch (e) {
    console.error(readFailedLine(`${writer}: the upstream entries of thought ${thought} were not written, the thought's own write standing`, e));
    return upstreamsUnavailable(e);
  }
}

/** The keys of a thought's stamp, which the server writes and a caller's metadata cannot (050, 073). */
export const STAMP_KEYS = ["actor_kind", "actor_name", "trust"] as const;
/**
 * A stamp key a patch named and the row kept: the key; the value the row
 * holds when it is a string; and whether it holds one at all (a JSON null
 * is none), so a value that is there but not a string (a raw writer's) is
 * not said to be unset.
 */
export type KeptKey = { key: (typeof STAMP_KEYS)[number]; value: string | null; present: boolean };

/**
 * The stamp keys a metadata patch named whose value the row did not take
 * (SMD-2744): the patch against the stamp update_thought answers it wrote
 * (088), read inside the write — no read after it, so no other write, pass
 * or clock stands between (the read-back this replaced met each of those in
 * turn). Undefined when the patch named none, or the database answered no
 * stamp (one before 088), so nothing is claimed; else the list — empty when
 * every named key matches the row (an echo, or a lower trust a change of
 * text declared).
 */
export function keptStampKeys(stamp: Record<string, unknown> | undefined, patch: Record<string, unknown> | undefined): KeptKey[] | undefined {
  const named = patch ? STAMP_KEYS.filter((k) => Object.hasOwn(patch, k)) : [];
  if (!named.length || !patch || !stamp) return undefined;
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  return named.filter((k) => !same(stamp[k], patch[k]))
    .map((k) => ({ key: k, value: typeof stamp[k] === "string" ? (stamp[k] as string) : null, present: stamp[k] !== undefined && stamp[k] !== null }));
}

/** What an edit did, as its reply states it. */
export type Updated = {
  id: string;
  /** The client_key the edit named its thought by, when no thought had it as its id (SMD-3314). */
  byClientKey?: string;
  updatedAt?: string;
  /** The text: moved and re-embedded, moved without a vector (the gate refused the call), or left alone. */
  contentChange: "reembedded" | "no_vector" | null;
  /** Whether the patch merged anything (088's answer): a key the server does not set changed, or a change of text took its trust — not a stamp key the row kept, nor one that echoed it. */
  metadataMerged: boolean;
  /** The stamp keys the patch named whose value the row did not take, with the value it holds (SMD-2744); absent when none. */
  kept?: KeptKey[];
  /** The patch merged nothing and kept nothing: it named what the thought already held (SMD-2744). */
  metadataEcho?: true;
  /** Whether the text counts as the one the thought held, by 003's fingerprint (088); absent when the database does not say. */
  sameText?: boolean;
  /** The row's metadata is SQL NULL (a raw writer's), which merges no patch, and the patch named a key the server does not set (088). */
  patchDropped?: true;
  /** The trust the patch sent, when the row did not take it: the word, or null for a null or a non-string. */
  trustSent?: string | null;
  /** Why a change of text left no trust, when the stamp says (review pass 7): the key has no kind, or the metadata is not an object (a raw writer's), which takes no stamp. */
  stampGap?: "no_kind" | "not_object";
  /** The pointer as the caller set it: an id, null for cleared, absent when left alone. */
  supersedes?: string | null;
  contextFailures: number;
  /** 018's pair: the edit's text is also another thought's, or another's stale fingerprint blocks this one's. */
  duplicateOf?: string;
  fingerprintHeldBy?: string;
  headWindow: HeadWindow | null;
  /** The gate's reason when it refused the embedding call (SMD-1903). */
  noVectorReason?: string;
  /** The support record's write (SMD-3896 PR 2), after the edit's, or alone; null when the edit sent no `support`. */
  support: SupportWrite | null;
  /** The edit sent `support` alone: the thought itself was not written, and `updatedAt` is not given. */
  supportOnly?: true;
  /** The upstream entries' write (SMD-3895 PR 2), after the edit's, or alone; null when the edit sent no `upstreams`. */
  upstreams: UpstreamsWrite | null;
  /** The edit sent `upstreams` alone (or with `support` alone): the thought itself was not written. */
  upstreamsOnly?: true;
  /** The stance the edit declared and how many thoughts it cites (SMD-1733); absent when it declared none. */
  grounding?: GroundingReport;
  /** The valid window as the edit left it (SMD-2011 PR 3); null from a brain before 187; absent when the edit named neither end. */
  window?: EditedWindow | null;
};

/**
 * A text the brain forgot (139, SMD-1723 PR 2) as a refusal: when, to a key
 * that can read. A capture-only key is told the text was forgotten and not
 * when, which says no more than a refusal must.
 */
function forgottenText(forgottenAt: string | null | undefined, reader: boolean): Refusal {
  return { code: "FORGOTTEN", retryable: false, ...(reader && forgottenAt ? { forgottenAt } : {}) };
}
/**
 * The refusal trigger's OB005 (139), with the time its DETAIL carries
 * ({forgotten_at}); null for any other error. A DETAIL that is no such JSON
 * leaves the time out, not the refusal.
 */
function forgottenRaised(e: unknown): { forgottenAt?: string } | null {
  if (sqlState(e) !== "OB005") return null;
  const { detail } = (e ?? {}) as { detail?: unknown };
  try {
    const at = (JSON.parse(String(detail ?? "")) as { forgotten_at?: unknown })?.forgotten_at;
    const when = typeof at === "string" ? new Date(at) : null;
    return when && !Number.isNaN(when.getTime()) ? { forgottenAt: when.toISOString() } : {};
  } catch {
    return {};
  }
}

/** A store's refusal of an edit or a delete (018, 032, 042) as a typed refusal. */
function storeRefusal(r: { error: string; currentUpdatedAt?: string; citedBy?: number; citations?: Citation[]; validFrom?: string; validUntil?: string }, id: string): Refusal {
  switch (r.error) {
    case "NOT_FOUND": return { code: "NOT_FOUND", retryable: false, id };
    case "STALE_READ": return { code: "REFUSED_STALE_READ", retryable: false, id, ...(r.currentUpdatedAt ? { currentUpdatedAt: r.currentUpdatedAt } : {}) };
    case "DUPLICATE_CONTENT": return { code: "REFUSED_DUPLICATE_CONTENT", retryable: false };
    case "SUPERSEDES_NOT_FOUND": return { code: "REFUSED_SUPERSEDES_UNKNOWN", retryable: false };
    case "WOULD_CYCLE": return { code: "REFUSED_WOULD_CYCLE", retryable: false, id };
    case "CITED": return { code: "REFUSED_CITED", retryable: false, id, ...(r.citedBy !== undefined ? { citedBy: r.citedBy } : {}), ...(r.citations ? { citations: r.citations } : {}) };
    case "WINDOW_ORDER": return { code: "REFUSED_WINDOW_ORDER", retryable: false, ...(r.validFrom ? { validFrom: r.validFrom } : {}), ...(r.validUntil ? { validUntil: r.validUntil } : {}), standing: true };
    default: return { code: "REFUSED", retryable: false, error: r.error };
  }
}

/**
 * The thought a write names (SMD-3314): the one with that id, else the one
 * keeping it as its client_key — for a key that can read; a capture-only key
 * names by id alone. `byClientKey` is the name when it was a key, so the
 * reply can say which thought it reached.
 */
export async function targetNamed(ctx: Ctx, principal: Principal, name: string): Promise<{ id: string; byClientKey?: string }> {
  if (!canRead(principal) || !UUID_RE.test(name)) return { id: name };
  const id = (await (await ctx.store()).thoughtsNamed([name])).get(name.toLowerCase());
  return id && id !== name.toLowerCase() ? { id, byClientKey: name.toLowerCase() } : { id: name };
}

export async function updateThought(ctx: Ctx, principal: Principal, { id: name, content, metadata_patch, if_unchanged_since, supersedes, support, upstreams, stance, acquisition, cites, allow_ungrounded, valid_from, valid_until }: Input<"update_thought">, opts: { plugin?: string } = {}): Promise<Outcome<Updated>> {
  // A support record alone is an update (SMD-3896 PR 2): of the record, not of the thought. A stance or cites alone is
  // one too (SMD-1733): the restatement, recorded as an audit event with an empty diff (046), and so is an acquisition
  // alone (SMD-3895: 188's update_thought counts it a declared event, as it counts a stance).
  // An end of the window alone is one (SMD-2011 PR 3), a clear among them.
  const ends = { valid_from, valid_until }, windowed = statesWindow(ends);
  const declares = stance !== undefined || acquisition !== undefined || (cites?.length ?? 0) > 0 || windowed;
  if (content === undefined && metadata_patch === undefined && supersedes === undefined && support === undefined && upstreams === undefined && !declares) return refuse({ code: "REFUSED_NOTHING_TO_UPDATE", retryable: false });
  // Upstream entries' kinds a capture-only key may not name (SMD-3895 PR 2), as capture refuses them.
  const upstreamsBad = upstreamsScope(upstreams, canRead(principal));
  if (upstreamsBad) return refuse(upstreamsBad);
  // The grounding arguments' shapes and scope (SMD-1733), before anything is read.
  const groundingBad = groundingProblem({ stance, acquisition, cites, allow_ungrounded }, canRead(principal));
  if (groundingBad) return refuse(groundingBad);
  const stated = windowEvent(ends);
  if (!stated.ok) return refuse(stated.refusal);
  // The shape here, as the two named refusals are; the function would raise on
  // it, and a raised message reads as a failure rather than a refusal. The
  // string "null" is not a clear — clearing is JSON null, and a client that
  // sends the word meant an id.
  if (typeof supersedes === "string" && !UUID_RE.test(supersedes)) return refuse({ code: "REFUSED_SUPERSEDES_SHAPE", retryable: false, value: supersedes, orNull: true });
  // A name that is no uuid names no thought, by id or by key: the function's
  // cast would raise it as a fault (review pass 2), as reset_capture_stamp's does.
  if (!UUID_RE.test(name)) return refuse({ code: "NOT_FOUND", retryable: false, id: name.slice(0, 80) });
  // The key is capture_thought's to set, once (SMD-3314): a patch moving it
  // would let one thought take another's name on every brain.
  if (metadata_patch !== undefined && Object.hasOwn(metadata_patch, "client_key")) return refuse({ code: "REFUSED_METADATA_SHAPE", retryable: false, problem: "reserved_key", key: "client_key" });
  // Text jsonb cannot hold, as capture's `metadata` is refused it (SMD-2534), before the embedding a change of text pays.
  const badPatch = metadata_patch !== undefined ? patchTextProblem(metadata_patch) : null;
  if (badPatch) return refuse(badPatch);
  // A patch's source is the origin label a capture's is (SMD-5384 review pass 2): its alphabet, trimmed and lower-cased,
  // or null to clear it. Any other value (a list, an object, `agent-memory.`) passed every check below, and a reader
  // took it as the label it spells.
  if (metadata_patch !== undefined && Object.hasOwn(metadata_patch, "source") && metadata_patch.source !== null
      && (typeof metadata_patch.source !== "string" || !SOURCE_RE.test(metadata_patch.source.trim().toLowerCase()))) {
    return refuse({ code: "REFUSED_METADATA_SHAPE", retryable: false, problem: "bad_source", key: "source" });
  }
  // …and stored as it was held (review pass 4): ` MCP ` was checked as `mcp` and kept as sent, which an egress
  // policy's `source:` term, reading it exactly, missed.
  const patchSource = metadata_patch !== undefined && typeof metadata_patch.source === "string" ? metadata_patch.source.trim().toLowerCase() : undefined;
  if (patchSource !== undefined) metadata_patch = { ...metadata_patch, source: patchSource };
  // The board's label is its importers' (SMD-3600), by a patch as by a capture: a key's own row relabelled so would be a
  // ticket row board-sync's release trusts (review pass 2).
  if (patchSource !== undefined && IMPORTER_SOURCES.has(patchSource)) return refuse({ code: "REFUSED_SOURCE_RESERVED", retryable: false, source: patchSource });
  // A plugin's labels are its own by a patch too (SMD-5384): its name as the source, and every key under its prefix,
  // whatever the value, null included, as a capture's keys are refused whatever theirs. A patch may still set another
  // source on a plugin's thought, which makes it claim less, not more. A patch's keys are held to no shape, so one is
  // named back only when it has a metadata key's (as patchTextProblem's are).
  const patchPlugin = patchSource !== undefined ? sourceOwner(ctx.pluginNames, patchSource, opts.plugin) : undefined;
  if (patchSource !== undefined && patchPlugin !== undefined) return refuse({ code: "REFUSED_SOURCE_RESERVED", retryable: false, source: patchSource, plugin: patchPlugin });
  for (const [key, value] of metadata_patch !== undefined ? Object.entries(metadata_patch) : []) {
    if (key === "source") continue; // answered above: a string, by its owner; anything else but null, bad_source
    const owner = labelOwner(ctx.pluginNames, key, value, opts.plugin) ?? nestedKeyOwner(ctx.pluginNames, value, opts.plugin);
    if (owner !== undefined) return refuse({ code: "REFUSED_METADATA_SHAPE", retryable: false, problem: "plugin_key", plugin: owner, ...(META_KEY_RE.test(key) ? { key } : {}) });
  }
  // The thought and the pointer, each by id else by client_key (SMD-3314).
  const { id, byClientKey } = await targetNamed(ctx, principal, name);
  if (typeof supersedes === "string") supersedes = (await targetNamed(ctx, principal, supersedes)).id;
  // The record's sources so too, in one read (review pass 1), as capture's are; and the grounding's cites (SMD-1733).
  if ((support !== undefined || cites?.length) && canRead(principal)) {
    const named = await (await ctx.store()).thoughtsNamed([...(support?.entries.map((e) => e.source_id) ?? []), ...(cites ?? [])]);
    if (support !== undefined) support = sourcesNamed(support, named);
    if (cites) cites = cites.map((c) => named.get(c.toLowerCase()) ?? c);
  }
  // …and its once-in-a-set rule asked again on the names (review pass 2), before the thought or the record is written.
  const twice = support !== undefined ? supportTwice(support) : null;
  if (twice) return refuse(twice);
  if ((support !== undefined || upstreams !== undefined) && content === undefined && metadata_patch === undefined && supersedes === undefined && !declares) {
    // A record, entries, or both, and nothing of the thought (SMD-3895 PR 2): the record first, as alone; the entries
    // after it, whatever the record answered, unless the call was refused (NOT_FOUND, a stale read); or entries alone,
    // their thought checked as the record's is.
    if (support === undefined) return upstreamsAlone(ctx, principal, { id, byClientKey, upstreams: upstreams!, ifUnchangedSince: if_unchanged_since });
    const alone = await supportAlone(ctx, principal, { id, byClientKey, support, ifUnchangedSince: if_unchanged_since });
    if (!alone.ok || upstreams === undefined) return alone;
    const written = await writeUpstreams(ctx, principal, id, upstreams, "update_thought");
    // The edit's open of the thought (034), which supportAlone logs only for a record that stood (review pass 1).
    if (written.ok && !alone.value.support?.ok) await ctx.logActions(principal, [{ tool: "update_thought", targetId: id }]);
    return ok({ ...alone.value, upstreams: written, upstreamsOnly: true });
  }
  // The edit's grounding (SMD-1733): what it rests on — its cites and its support record's sources — and an
  // inferred edit resting on nothing refused before its embedding is paid for. An edit offers no derived_from.
  const grounded = await groundingEvent(ctx, { stance, acquisition, cites, allow_ungrounded }, canRead(principal), undefined, support, id);
  // An edit of a thought that is not there is refused NOT_FOUND, not told to cite (review pass 2): asked only when the
  // grounding refused, as the write's own read answers NOT_FOUND otherwise.
  if (!grounded.ok && grounded.refusal.code === "UNGROUNDED" && !(await (await ctx.store()).thoughtVersion(id))) return refuse({ code: "NOT_FOUND", retryable: false, id });
  if (!grounded.ok) return grounded;
  // Cites that all named the edit's own thought, and nothing else to change: nothing to update (review pass 2).
  if (grounded.value === null && !windowed && content === undefined && metadata_patch === undefined && supersedes === undefined && support === undefined && upstreams === undefined) return refuse({ code: "REFUSED_NOTHING_TO_UPDATE", retryable: false });

  // Only re-embed when the text actually changed. A metadata-only edit
  // must not spend two model calls, nor risk replacing a good vector.
  // The gate as at capture (SMD-1903), asked only when the text moves:
  // refused, the new text is stored and the stale vector cleared with it
  // (update_thought's rule: content and no vector is NULL), and the
  // reply says so.
  // The subject is the ROW — its own source, type and topics, which a
  // capture cannot know but an edit can: one read, only when the text
  // moves (first review pass: an edit judged under the capture's bare
  // {source: "mcp"} let a row a type: or source: term names slip past).
  // A row that is not there is judged as bare and refused by the write.
  // Here a `source:` term DOES gate: the label is the row's, written by
  // the server at its capture, not a claim on this call — the opposite of
  // capture_thought, which keeps its caller-claimed `source` off the
  // subject so it cannot gate (SMD-1941).
  const cfg = ctx.embedConfig();
  const existing = content !== undefined ? await (await ctx.store()).getThought(id) : null;
  // A forgotten text, before its embedding is paid for (SMD-1723 PR 2), as at capture — unless the edit resends the
  // row's own text, which the refusal trigger lets by (review pass 3: a row with no fingerprint holding a forgotten
  // text was refused here and taken by the database).
  if (content !== undefined && existing?.content !== content) {
    const forgottenAt = await (await ctx.store()).textForgottenAt(content);
    if (forgottenAt !== null) return refuse(forgottenText(forgottenAt, canRead(principal)));
  }
  const subject: EgressSubject = { kind: "edit", actor: principal.name, metadata: existing?.metadata ?? { source: "mcp" }, content };
  const gate = content !== undefined ? decideCalls(subject, cfg, cfg.egress) : undefined;
  // An edit whose provider does not answer is still refused whole; the provider's state hears it either way (SMD-2890, review pass 1).
  // Refused coded (SMD-2892): retryable while the provider is away, final on its other answers — never the provider's
  // raw error, which reached the caller as a FAILED fault (500) carrying the provider's words under its base.
  const embedStarted = performance.now();
  let embedded: EmbeddedCapture | undefined;
  if (content !== undefined && gate?.embeddings.allowed) {
    try {
      embedded = await ctx.embedder.embedCapture(content, subject);
      heardFrom(ctx.providerHealth, embedStarted);
    } catch (e) {
      heardFrom(ctx.providerHealth, embedStarted, e);
      const refused = embeddingProviderError(e, cfg.embeddings, canRead(principal));
      if (!refused) throw e;
      console.error(`update_thought: the embedding provider at ${shownBase(cfg.embeddings)} ${refused.retryable ? `was unavailable: ${refused.detail}` : `refused the edit's embedding: ${providerLogWords(e, cfg.embeddings)}`}`);
      return refuse(refused);
    }
  }

  // The version the record names where it names none (review pass 1), so an edit landing between the two writes
  // refuses it THOUGHT_MOVED rather than having it stamped on the edited text: a change of text's own, hashed beside
  // the record's write (update_thought's answer carries no fingerprint, and a read there would see the other edit);
  // an edit that leaves the text, the version read just before it, which a text moved since refuses all the same.
  let supportRecord = support;
  if (support !== undefined && support.fingerprint === undefined && content === undefined) {
    const version = await (await ctx.store()).thoughtVersion(id);
    if (version) supportRecord = { ...support, fingerprint: version.fingerprint };
  }

  let result: Awaited<ReturnType<ThoughtStore["updateThought"]>>;
  try {
    result = await (await ctx.store()).updateThought({
      id,
      content,
      metadataPatch: metadata_patch,
      embedding: embedded?.embedding,
      chunks: embedded?.chunks,
      // The schema took it by since.ts's rule; its normal form reaches the cast, which reads no offset past ±15:59 that
      // Date does (SMD-2534). update_thought compares at milliseconds (021, 148), the precision the form keeps. A caller
      // past the schema hands the cast its own text, as before.
      ifUnchangedSince: if_unchanged_since === undefined ? undefined : isoTime(if_unchanged_since, false) ?? if_unchanged_since,
      actor: { ...actorOf(ctx, principal), ...(gate?.record ? { egress: gate.record } : {}) },
      // Read by update_thought only with content, when the vector moves (021).
      embeddingModel: embedded?.model,
      // 061: the windows' recipe when the new text made windows; the patch
      // is the caller's, so no tag recipe (SMD-1731).
      lineage: captureLineage(cfg, embedded, undefined),
      // 032: only the key the caller named reaches the envelope — absent
      // must stay absent, since null means CLEAR at the function.
      provenance: supersedes !== undefined ? { supersedes } : undefined,
      // 046's write event (SMD-1733): the edit's stance, what it rests on, the override; absent when it declares none.
      // And the window's ends it names (SMD-2011 PR 3), a null clearing one.
      ...(grounded.value || windowed ? { event: { ...(grounded.value?.event ?? {}), ...stated.event } } : {}),
    });
  } catch (e) {
    // 139's refusal trigger, as at capture.
    const raised = forgottenRaised(e);
    if (raised) return refuse(forgottenText(raised.forgottenAt, canRead(principal)));
    // 184's grounding rule, met by the database after the check above.
    const ungroundedRaised = groundingRaised(e);
    if (ungroundedRaised) return refuse(ungroundedRaised);
    const badWindow = windowRaised(e, ends);
    if (badWindow) return refuse(badWindow);
    throw e;
  }

  if (!result.ok) return refuse(storeRefusal(result, id));

  // SMD-2744 PR 2: the three stamp keys are the server's (050, 073) — the
  // key's that wrote the current text, and the trust that write declared —
  // so a patch naming one is merged in name only, and the reply said
  // "metadata merged" while the row kept its own (SMD-2664's review pass 5).
  // update_thought answers, from inside the write (088), the stamp it left,
  // whether the patch merged anything, and whether the text counts as the
  // same; the reply names each named key the row did not take. A database
  // before 088 answers none of these, and the reply says what it said; one
  // that answers a stamp and no boolean verdict is read as not merged — a
  // null was read as merged (review pass 6).
  const kept = keptStampKeys(result.stamp, metadata_patch);
  const merged = metadata_patch !== undefined && (result.metadataMerged ?? result.stamp === undefined);

  // Click-through relevance (034): the caller edited this id after a
  // search. Only on a written edit, not a refusal. SMD-1719: an edit that
  // sets `supersedes` also names a returned id as this thought's source —
  // the same act as a capture's pointer, and the path capture_thought's
  // re-capture note sends the caller down. The function accepted the
  // pointer (a ghost or a loop was refused above), so it is a cite of the
  // SUPERSEDED id; the edited id stays "opened". One batch, one round trip.
  // The support record (SMD-3896 PR 2), after the edit, in a write of its own (writeSupport): on a change of text,
  // a fingerprint it names must be the new text's. Its sources' cites, a record written's alone, ride the edit's
  // batch, which is logged whether or not the record was written: the edit stands either way (review pass 1).
  const supportWrite = supportRecord !== undefined ? await writeSupport(ctx, principal, id, supportRecord, "update_thought", content) : null;
  // The upstream entries (SMD-3895 PR 2), after the edit and its record, in a write of their own.
  const upstreamsWrite = upstreams !== undefined ? await writeUpstreams(ctx, principal, id, upstreams, "update_thought") : null;
  await ctx.logActions(principal, [
    { tool: "update_thought", targetId: id },
    ...(typeof supersedes === "string" ? citeRows("update_thought", { supersedes }) : []),
    ...(supportWrite?.cites ?? []),
  ]);

  return ok({
    id,
    ...(byClientKey ? { byClientKey } : {}),
    ...(result.updatedAt !== undefined ? { updatedAt: result.updatedAt } : {}),
    contentChange: content === undefined ? null : gate?.embeddings.allowed ? "reembedded" : "no_vector",
    metadataMerged: merged,
    // "It already held what the patch named" only where the text counts as
    // the same: on a change of text the stamp moved to the editor even when
    // it matches the patch (review pass 5).
    ...(metadata_patch !== undefined && !merged && !kept?.length && result.sameText !== false && !result.patchDropped ? { metadataEcho: true } : {}),
    ...(result.patchDropped ? { patchDropped: true } : {}),
    // The trust the patch sent, when it named one and the row did not take
    // it: the hint's reason on a change of text turns on it (review pass 5).
    ...(kept?.some((k) => k.key === "trust") && metadata_patch ? { trustSent: typeof metadata_patch.trust === "string" ? metadata_patch.trust : null } : {}),
    // A change of text writes actor_name onto any object metadata, so a
    // stamp without it is metadata that is not an object, and one without
    // actor_kind is a key with no kind (review pass 7: "your key has no
    // kind" was said of an array row's classified key).
    ...(result.sameText === false && kept?.some((k) => k.key === "trust" && !k.present) && result.stamp
      ? typeof result.stamp.actor_name !== "string" ? { stampGap: "not_object" as const }
        : typeof result.stamp.actor_kind !== "string" ? { stampGap: "no_kind" as const } : {}
      : {}),
    ...(kept?.length ? { kept } : {}),
    ...(result.sameText !== undefined ? { sameText: result.sameText } : {}),
    ...(supersedes !== undefined ? { supersedes } : {}),
    contextFailures: embedded?.contextFailures ?? 0,
    ...(result.duplicateOf ? { duplicateOf: result.duplicateOf } : {}),
    ...(result.fingerprintHeldBy ? { fingerprintHeldBy: result.fingerprintHeldBy } : {}),
    headWindow: headWindowOf(embedded),
    ...(gate && !gate.embeddings.allowed ? { noVectorReason: gate.embeddings.reason } : {}),
    support: supportWrite?.support ?? null,
    upstreams: upstreamsWrite,
    ...(grounded.value?.report ? { grounding: grounded.value.report } : {}),
    ...(windowed ? { window: result.window ?? null } : {}),
  });
}

/**
 * if_unchanged_since for a write that leaves the thought itself (a support record alone, upstream entries alone): the
 * thought's version as it stands, read and compared at milliseconds as update_thought compares it (148). No thought:
 * NOT_FOUND; one written since: a stale read. Else the version read, whose fingerprint a record names.
 */
async function unchangedSince(ctx: Ctx, id: string, ifUnchangedSince: string): Promise<{ fingerprint: string } | { refusal: Refusal }> {
  const version = await (await ctx.store()).thoughtVersion(id);
  if (!version) return { refusal: { code: "NOT_FOUND", retryable: false, id } };
  const given = new Date(isoTime(ifUnchangedSince, false) ?? ifUnchangedSince).getTime();
  if (version.at !== null && new Date(version.at).getTime() > given) return { refusal: { code: "REFUSED_STALE_READ", retryable: false, id, currentUpdatedAt: new Date(version.at).toISOString() } };
  return version;
}

/**
 * update_thought with `support` alone (SMD-3896 PR 2): the record is written and the thought is not, so no embedding
 * and no update_thought call. if_unchanged_since guards the thought as it stands, read and compared at milliseconds as
 * update_thought compares it (148): a thought written since is a stale read, as an edit's would be. The check and the
 * write are two statements, so the record names the version the check read where it names none (review pass 1): an
 * edit landing between them refuses it THOUGHT_MOVED. A thought that is not there is refused as an edit of one is,
 * NOT_FOUND, whether record_support says it never was or was forgotten (an edit's update_thought answers a forgotten
 * id NOT_FOUND too). Every other refusal of the record's is a value, as beside an edit. A raise is the call's fault:
 * nothing else was written, so it is not turned into a value as it is beside a write that stands. A record written
 * or unchanged is an edit's open of the thought (034); one written is a cite of each source too.
 */
async function supportAlone(ctx: Ctx, principal: Principal, a: { id: string; byClientKey?: string; support: SupportRecordInput; ifUnchangedSince?: string }): Promise<Outcome<Updated>> {
  let record = a.support;
  if (a.ifUnchangedSince !== undefined) {
    const version = await unchangedSince(ctx, a.id, a.ifUnchangedSince);
    if ("refusal" in version) return refuse(version.refusal);
    if (record.fingerprint === undefined) record = { ...record, fingerprint: version.fingerprint };
  }
  const { support, cites } = await recordSupportOf(ctx, principal, a.id, record, "update_thought");
  if (!support.ok && (support.error === "THOUGHT_NOT_FOUND" || support.error === "FORGOTTEN")) return refuse({ code: "NOT_FOUND", retryable: false, id: a.id });
  if (support.ok) await ctx.logActions(principal, [{ tool: "update_thought", targetId: a.id }, ...cites]);
  return ok({
    id: a.id, ...(a.byClientKey ? { byClientKey: a.byClientKey } : {}),
    contentChange: null, metadataMerged: false, contextFailures: 0, headWindow: null, support, supportOnly: true, upstreams: null,
  });
}

/**
 * update_thought with `upstreams` alone (SMD-3895 PR 2): the entries are written and the thought is not, as supportAlone
 * writes a record alone. if_unchanged_since guards the thought as it stands, as there. A thought that is not there is
 * refused NOT_FOUND, whether 190 says it never was or was forgotten. Every other refusal of the entries' is a value. A
 * raise is the call's fault: nothing else was written. Entries written or unchanged are an edit's open of the thought.
 */
async function upstreamsAlone(ctx: Ctx, principal: Principal, a: { id: string; byClientKey?: string; upstreams: UpstreamInput[]; ifUnchangedSince?: string }): Promise<Outcome<Updated>> {
  if (a.ifUnchangedSince !== undefined) {
    const version = await unchangedSince(ctx, a.id, a.ifUnchangedSince);
    if ("refusal" in version) return refuse(version.refusal);
  }
  const upstreams = await (await ctx.store()).recordUpstreams({ thought: a.id, entries: a.upstreams, actor: actorOf(ctx, principal), scope: writerScope(principal) });
  if (!upstreams.ok && (upstreams.error === "THOUGHT_NOT_FOUND" || upstreams.error === "FORGOTTEN")) return refuse({ code: "NOT_FOUND", retryable: false, id: a.id });
  if (upstreams.ok) await ctx.logActions(principal, [{ tool: "update_thought", targetId: a.id }]);
  return ok({
    id: a.id, ...(a.byClientKey ? { byClientKey: a.byClientKey } : {}),
    contentChange: null, metadataMerged: false, contextFailures: 0, headWindow: null, support: null, upstreams, upstreamsOnly: true,
  });
}

/** What a delete did (042): the citations it detached (only when asked) and the expired or superseded ones it marked. */
export type Deleted = { id: string; byClientKey?: string; detached?: number; inactive?: number };

export async function deleteThought(ctx: Ctx, principal: Principal, { id: name, detach_citations }: Input<"delete_thought">): Promise<Outcome<Deleted>> {
  // A name that is no uuid names no thought (review pass 2); else the thought by id, else by client_key (SMD-3314).
  if (!UUID_RE.test(name)) return refuse({ code: "NOT_FOUND", retryable: false, id: name.slice(0, 80) });
  const { id, byClientKey } = await targetNamed(ctx, principal, name);
  const result = await (await ctx.store()).deleteThought({
    id,
    actor: actorOf(ctx, principal),
    // 042: the refusal is the default; the way through is named here.
    detach: detach_citations === true,
  });
  if (!result.ok) return refuse(storeRefusal(result, id));

  // Click-through relevance (034): the caller deleted this id after a
  // search — a strong signal it was the one they meant. Only on success.
  await ctx.logActions(principal, [{ tool: "delete_thought", targetId: id }]);

  return ok({
    id,
    ...(byClientKey ? { byClientKey } : {}),
    ...(result.detached ? { detached: result.detached } : {}),
    ...(result.inactive ? { inactive: result.inactive } : {}),
  });
}

/**
 * What a forget did (139, 144; SMD-1723 PR 2 and 3): the evidence; the client_key it was named by; the thought's own
 * client_key, read before the forget redacted it, so a copy of the call can name the thought on a brain that knows it
 * by that key alone; and the other thoughts here the name is: those forgotten with it, and those it could not forget.
 */
export type Forgotten = ForgetEvidence & { byClientKey?: string; clientKey?: string; alsoForgotten?: string[]; notForgotten?: { id: string; code: string; errno?: string }[] };
export type ForgetCode = "NOT_FOUND" | "REFUSED_CONFIRM" | "FORGOTTEN" | "REFUSED_CITED" | "REPLAYING" | "REFUSED";

/** How much a forget's refusal before its first thought says: none there, forgotten already, or a text still held. */
const refusalRank = (error: string) => (error === "NOT_FOUND" ? 0 : error === "FORGOTTEN" ? 1 : 2);

export async function forgetThought(ctx: Ctx, principal: Principal, { id: name, confirm, detach_citations }: Input<"forget_thought">): Promise<Outcome<Forgotten, ForgetCode>> {
  // The echo first, before anything is read (the ticket's Work 4): the name
  // exactly as sent, an id or a client_key, not as it resolves — a copy of
  // the call to another brain carries the same pair, where the id differs.
  if (confirm !== name) return refuse({ code: "REFUSED_CONFIRM", retryable: false, id: name.slice(0, 80) });
  // A name that is no uuid names no thought, as at delete.
  if (!UUID_RE.test(name)) return refuse({ code: "NOT_FOUND", retryable: false, id: name.slice(0, 80) });
  // Every thought here the name is (SMD-1723 PR 3, review pass 1): one name
  // is one thought across brains (SMD-3314's client_key), and forgetting is
  // not undone, so none of its copies here is left with the text. First the
  // thought with that id, else the one keeping it as its key, standing
  // (SMD-3314's rule); then, for a key that can read, the thought the log
  // holds under that id (deleted before), and every thought that kept it as
  // its key, standing or deleted — a forget copied from another brain names
  // the copy so, and a delete copied before may have taken the row. The first
  // forgotten is the reply's; a CITED before it stops the rest. One not
  // forgotten after it — refused, or a fault, each its own transaction — or
  // refused before it holding its text is named in the reply (notForgotten),
  // never dropped (review passes 2 and 5). With none forgotten, the refusal
  // that says most is the answer (refusalRank, review pass 4).
  const store = await ctx.store();
  const actor = actorOf(ctx, principal);
  const detach = detach_citations === true;
  const lower = name.toLowerCase();
  const named = await targetNamed(ctx, principal, name);
  const order = [named.id.toLowerCase()];
  if (canRead(principal)) {
    if (named.byClientKey) order.push(lower);
    order.push(...(await store.thoughtsKeyed(lower)));
  }
  const ids = [...new Set(order)];
  let first: { id: string; key: string | null; result: Extract<ForgetResult, { ok: true }> } | undefined;
  let refused: { id: string; result: Extract<ForgetResult, { ok: false }> } | undefined;
  const also: string[] = [];
  // Every copy's support dependents (181, SMD-5472): the ledger keeps irreproducible[] for each copy, but nothing keeps
  // these, so the reply carries the union or they are lost (review pass 1).
  const resting = new Set<string>();
  const missed: NonNullable<Forgotten["notForgotten"]> = [];
  // Refused before the first thought forgotten, holding its text: named too if a later one is (review pass 5).
  const heldBefore: { id: string; code: string }[] = [];
  for (const id of ids) {
    if (!first) {
      // The thought's own key before its forget redacts it: the reply names it.
      const key = canRead(principal) ? await store.clientKeyOf(id) : null;
      const r = await store.forgetThought({ id, actor, detach });
      if (r.ok) { first = { id, key, result: r }; for (const t of r.supportDependents) resting.add(t); missed.push(...heldBefore); continue; }
      // A refusal that leaves a text here outranks FORGOTTEN, which outranks NOT_FOUND: a call sent again after a
      // partial forget, its first thought forgotten already, answers what still holds the text, never "nothing is
      // left" (review pass 4).
      if (!refused || refusalRank(r.error) > refusalRank(refused.result.error)) refused = { id, result: r };
      if (r.error === "CITED") break;
      if (refusalRank(r.error) === 2) heldBefore.push({ id, code: r.error });
      continue;
    }
    // After the first: each its own transaction, so a refusal or a fault here leaves what came before forgotten, and
    // is said rather than lost; one forgotten already, or no longer there, is nothing left.
    try {
      const r = await store.forgetThought({ id, actor, detach });
      if (r.ok) { also.push(id); for (const t of r.supportDependents) resting.add(t); }
      else if (r.error !== "NOT_FOUND" && r.error !== "FORGOTTEN") missed.push({ id, code: r.error });
    } catch (e) {
      // FAILED, its SQLSTATE beside it: a code is a word the reply's values keep (review pass 3: 57P01 read null).
      const errno = sqlState(e);
      missed.push({ id, code: "FAILED", ...(errno ? { errno } : {}) });
    }
  }
  if (!first) {
    const id = refused?.id ?? named.id;
    const result = refused?.result ?? { ok: false as const, error: "NOT_FOUND" };
    switch (result.error) {
      case "NOT_FOUND": return refuse({ code: "NOT_FOUND", retryable: false, id });
      case "FORGOTTEN": return refuse({ code: "FORGOTTEN", retryable: false, id, ...(result.forgottenAt ? { forgottenAt: result.forgottenAt } : {}) });
      case "CITED": return refuse({ code: "REFUSED_CITED", retryable: false, id, op: "forget", ...(result.citedBy !== undefined ? { citedBy: result.citedBy } : {}), ...(result.citations ? { citations: result.citations } : {}) });
      case "REPLAYING": return refuse({ code: "REPLAYING", retryable: true, id });
      default: return refuse({ code: "REFUSED", retryable: false, error: result.error });
    }
  }
  // No action-log row, as delete_thought writes: 034's log is the very store
  // the forget just cleared of this id.
  const { ok: _ok, ...evidence } = first.result;
  return ok({
    ...evidence,
    supportDependents: [...resting].sort(),
    ...(first.id !== lower ? { byClientKey: lower } : {}),
    ...(first.key && first.key !== lower ? { clientKey: first.key } : {}),
    ...(also.length ? { alsoForgotten: also } : {}),
    ...(missed.length ? { notForgotten: missed } : {}),
  });
}

/** What the operator's reset did (086, SMD-2744): whether anything had settled the label, whether a moved label was put back, the declines that no longer count, and the label the row is left with. */
export type StampReset = { id: string; reset: boolean; restored: boolean; movedBy: string | null; declines: number; declinedBy: string[]; stamp: ActorStamp; caller: string };
export type StampResetCode = "NOT_FOUND" | "REFUSED_NOT_OPERATOR" | "REFUSED_NOT_CAPTURE_STAMP";

export async function resetCaptureStamp(ctx: Ctx, principal: Principal, { id }: Input<"reset_capture_stamp">): Promise<Outcome<StampReset, StampResetCode>> {
  // A string that is no uuid names no thought; the function's cast would
  // raise it as a fault.
  if (!UUID_RE.test(id)) return refuse({ code: "NOT_FOUND", retryable: false, id });
  // Who may is the database's to say: the key's registry kind, which the
  // server does not hold — the function refuses any key not classified
  // operator, and names the caller in the event it appends.
  const result = await (await ctx.store()).resetCaptureStamp({ id, actor: actorOf(ctx, principal) });
  if (!result.ok) {
    switch (result.error) {
      case "NOT_FOUND": return refuse({ code: "NOT_FOUND", retryable: false, id });
      case "NOT_OPERATOR": return refuse({ code: "REFUSED_NOT_OPERATOR", retryable: false, key: principal.name, kind: result.kind ?? null });
      case "NOT_CAPTURE_STAMP": return refuse({ code: "REFUSED_NOT_CAPTURE_STAMP", retryable: false, id });
    }
  }
  // No action-log row: 034's log is click-through relevance, and a reset is
  // a ruling on a label, not a sign the caller found what it searched for.
  return ok({ id, reset: result.reset, restored: result.restored, movedBy: result.movedBy, declines: result.declines, declinedBy: result.declinedBy, stamp: result.stamp, caller: principal.name });
}

/** What an evidence append did (SMD-2690 PR 3b): whether it added the entry or found it there, the list's length after, and the thought's stamp. */
export type EvidenceAppended = { id: string; byClientKey?: string; action: "appended" | "already_exists"; evidenceCount: number; updatedAt?: string };
export type EvidenceCode = "NOT_FOUND" | "REFUSED_THOUGHT_EVIDENCE" | "THOUGHT_EVIDENCE_BUSY";

/**
 * An entry's identity: sha256 of its label, its excerpt and the thought's id,
 * in hex — schemas/smart-ingest's append's rule, so an entry that append wrote
 * is found here too.
 */
export function evidenceIdentity(sourceLabel: string, excerpt: string, id: string): string {
  return createHash("sha256").update(sourceLabel + excerpt + id, "utf8").digest("hex");
}

/**
 * An append's wait before it reads the thought again, after another write moved
 * it under its read: at random, up to this many milliseconds times the tries so
 * far, so a batch of appends to one thought (smart-ingest's) all land (review
 * pass 1: three tries with no wait refused four of eight at once).
 */
const EVIDENCE_BACKOFF_MS = 15;

/**
 * Append an evidence entry to a thought's metadata.evidence (SMD-2690 PR 3b):
 * read the list, add the entry unless one with its identity is there, and
 * write the list back through update_thought with the row's stamp as
 * if_unchanged_since — an edit the event log records as any metadata edit is.
 * A write between the read and the edit is a STALE_READ, and the append reads
 * again, so appends at once each keep the others' entries; past its tries it
 * answers THOUGHT_EVIDENCE_BUSY, retryable, as the same call can then land.
 */
export async function appendThoughtEvidence(ctx: Ctx, principal: Principal, { id: name, source_label, excerpt, source, extracted_at }: Input<"append_thought_evidence">): Promise<Outcome<EvidenceAppended, EvidenceCode>> {
  // A name that is no uuid names no thought, by id or by key; else the thought by id, else by client_key (SMD-3314).
  if (!UUID_RE.test(name)) return refuse({ code: "NOT_FOUND", retryable: false, id: name.slice(0, 80) });
  const target = await targetNamed(ctx, principal, name);
  // The id as Postgres writes it, lower-case: the identity hashes it, as the
  // vendored append hashes p_thought_id::text (review pass 1: an upper-case id
  // added the same entry twice).
  const id = target.id.toLowerCase();
  const store = await ctx.store();
  const identity = evidenceIdentity(source_label, excerpt, id);
  const named = target.byClientKey ? { byClientKey: target.byClientKey } : {};
  for (let tries = 1; ; tries++) {
    const row = await store.getThought(id);
    if (!row) return refuse({ code: "NOT_FOUND", retryable: false, id });
    const meta: unknown = row.metadata;
    // The stored type where the store read it: a SQL NULL or a JSON null reads as {} above, and a patch merged into a
    // JSON null makes an array of the row's metadata (review pass 1).
    const notObject = row.metadataType !== undefined ? row.metadataType !== "object" : !isRecord(meta);
    if (notObject) return refuse({ code: "REFUSED_THOUGHT_EVIDENCE", retryable: false, id, problem: "metadata_not_object" });
    const held: unknown = (meta as Record<string, unknown>).evidence ?? [];
    if (!Array.isArray(held)) return refuse({ code: "REFUSED_THOUGHT_EVIDENCE", retryable: false, id, problem: "not_list" });
    const stamp = row.updated_at ? { updatedAt: row.updated_at } : {};
    if (held.some((e) => e !== null && typeof e === "object" && (e as Record<string, unknown>)._identity === identity)) {
      return ok({ id, ...named, action: "already_exists", evidenceCount: held.length, ...stamp });
    }
    // update_thought compares COALESCE(updated_at, created_at): a raw writer's row with no updated_at is checked by its
    // created_at (review pass 1: unchecked, appends at once lost entries), and one with neither has nothing an edit is
    // checked against, so appends at once would each answer "appended" over the others (review pass 2). Refused.
    const stampedAt = row.updated_at ?? row.created_at;
    if (!stampedAt) return refuse({ code: "REFUSED_THOUGHT_EVIDENCE", retryable: false, id, problem: "unstamped" });
    if (held.length >= EVIDENCE_LIMITS.entries) return refuse({ code: "REFUSED_THOUGHT_EVIDENCE", retryable: false, id, problem: "full", count: held.length });
    // The vendored append's entry, its keys all present: a reader of either finds one shape.
    const entry = { _identity: identity, source: source ?? null, extracted_at: extracted_at ?? new Date().toISOString(), excerpt, source_label };
    const result = await store.updateThought({
      id,
      metadataPatch: { evidence: [...held, entry] },
      ifUnchangedSince: stampedAt,
      actor: actorOf(ctx, principal),
    });
    // update_thought merges no patch into a SQL NULL: nothing was written (a store that reads no type reaches here).
    if (result.ok && result.patchDropped) return refuse({ code: "REFUSED_THOUGHT_EVIDENCE", retryable: false, id, problem: "metadata_not_object" });
    if (result.ok) return ok({ id, ...named, action: "appended", evidenceCount: held.length + 1, ...(result.updatedAt !== undefined ? { updatedAt: result.updatedAt } : {}) });
    if (result.error === "STALE_READ" && tries < EVIDENCE_LIMITS.tries) {
      await Bun.sleep(Math.random() * EVIDENCE_BACKOFF_MS * tries);
      continue;
    }
    // Not the caller's old read, as update_thought's stale read is, but other writes in the way: retryable (review pass 2).
    if (result.error === "STALE_READ") return refuse({ code: "THOUGHT_EVIDENCE_BUSY", retryable: true, id });
    if (result.error === "NOT_FOUND") return refuse({ code: "NOT_FOUND", retryable: false, id });
    // An edit with no content and no pointer refuses nothing else: anything more is a fault, not a refusal of the caller's.
    throw new Error(`update_thought refused an evidence append on ${id}: ${result.error}`);
  }
}

/**
 * A proposal's decision (SMD-3338): what it wrote or cleared, the pointers its
 * lapse cleared (082), and who the row records as deciding it (114) — null
 * where it records none, `reviewerRecorded` false on a brain short of 114.
 * `writersUnread`: an unforced accept on a brain short of 094, whose WRITER
 * check did not run.
 */
export type ProposalReview = {
  id: string; decision: "accept" | "reject"; status: "accepted" | "rejected"; forced: boolean;
  /** The row's status before this decision (a reject of an accepted row undoes what it can; of a rejected row it replaces the decision, its note and its reviewer). */
  previousStatus: string;
  /** A reject of an accepted row: whether the accept had written the pointer (false: it was there already, and stays). */
  previousPointerWritten: boolean | null;
  supersedingId: string | null; supersededId: string | null;
  /** An accept: whether it wrote the pointer (false: the pointer already held that value). */
  written: boolean | null;
  /** A reject: whether it cleared the pointer this proposal had written. */
  cleared: boolean | null;
  lapsed: { id: string; onto: string }[];
  reviewer: Reviewer | null; reviewerRecorded: boolean; writersUnread: boolean; caller: string;
};
export type ProposalReviewCode = "NOT_FOUND" | "REFUSED_EDITED_SINCE" | "REFUSED_LINEAGE_PAIR" | "REFUSED_WRITER" | "REFUSED_REVIEW_ARGUMENT" | "REFUSED_DIRECTION_REQUIRED"
  | "REFUSED_ALREADY_ACCEPTED" | "REFUSED_ALREADY_SUPERSEDES" | "REFUSED_PROPOSAL_WOULD_CYCLE" | "REFUSED_SUPERSEDED_GONE" | "REFUSED";

/**
 * Accept or reject a supersession proposal (SMD-3338): the CLI's
 * --accept/--reject over the contract, open to any write key, agents
 * included (the maintainer's call, 2026-10-26) — the row records who decided
 * (114). Its checks are the CLI's, each refused by name, and `force` waives
 * on an accept what --force waives: a text edited since judged (as a stale
 * row's most often is), a lineage pair, a WRITER flag.
 */
export async function reviewSupersessionProposal(ctx: Ctx, principal: Principal, { id, decision, direction, note, force }: Input<"review_supersession_proposal">): Promise<Outcome<ProposalReview, ProposalReviewCode>> {
  // The CLI's argument rules (reviewProblem): a reject takes neither a
  // direction nor force, and a note may not begin with the pass's marker —
  // rebuild_derived reads a rejection carrying it as the pass's own and sets
  // it stale again when a text moves (067).
  if (decision === "reject" && direction !== undefined) return refuse({ code: "REFUSED_REVIEW_ARGUMENT", retryable: false, problem: "direction_on_reject" });
  if (decision === "reject" && force === true) return refuse({ code: "REFUSED_REVIEW_ARGUMENT", retryable: false, problem: "force_on_reject" });
  if (note !== undefined && note.trimStart().startsWith(PASS_SETTLED_PREFIX)) return refuse({ code: "REFUSED_REVIEW_ARGUMENT", retryable: false, problem: "note_marker" });
  // A string that is no uuid names no proposal; the function's cast would raise it as a fault.
  if (!UUID_RE.test(id)) return refuse({ code: "NOT_FOUND", retryable: false, id });
  const r = await (await ctx.store()).reviewProposal({ id, decision, note, direction, force, actor: actorOf(ctx, principal) });
  if (!r.ok) {
    const w = r.writers && r.writers !== "no-094" ? r.writers : null;
    switch (r.error) {
      case "NOT_FOUND": return refuse({ code: "NOT_FOUND", retryable: false, id });
      case "EDITED_SINCE": return refuse({ code: "REFUSED_EDITED_SINCE", retryable: false, id, olderEdited: r.older_edited === true, newerEdited: r.newer_edited === true });
      case "LINEAGE_PAIR": return refuse({ code: "REFUSED_LINEAGE_PAIR", retryable: false, id, status: r.status ?? null, flags: w?.flags ?? [] });
      case "WRITER": return refuse({ code: "REFUSED_WRITER", retryable: false, id, status: w?.status ?? "pending", flags: r.flags ?? [], edited: w?.edited === true,
        lapses: { older: w?.sides.older.lapses.length ?? 0, newer: w?.sides.newer.lapses.length ?? 0 } });
      case "DIRECTION_REQUIRED": return refuse({ code: "REFUSED_DIRECTION_REQUIRED", retryable: false, id, verdict: String(r.verdict) });
      case "ALREADY_ACCEPTED": return refuse({ code: "REFUSED_ALREADY_ACCEPTED", retryable: false, id, supersedingId: String(r.superseding_id) });
      case "ALREADY_SUPERSEDES": return refuse({ code: "REFUSED_ALREADY_SUPERSEDES", retryable: false, id, supersedingId: String(r.superseding_id), currentId: String(r.current) });
      // 032: update_thought's answers, passed on by 029 with the pair added.
      case "WOULD_CYCLE": return refuse({ code: "REFUSED_PROPOSAL_WOULD_CYCLE", retryable: false, id, supersedingId: String(r.superseding_id), supersededId: String(r.superseded_id), chainTooLong: /chain longer/.test(r.detail ?? "") });
      case "SUPERSEDES_NOT_FOUND": return refuse({ code: "REFUSED_SUPERSEDED_GONE", retryable: false, id, supersededId: String(r.superseded_id) });
      default: return refuse({ code: "REFUSED", retryable: false, error: String(r.error) });
    }
  }
  // A reject of an accepted row names the pair the accept stood on: 029's
  // reject answers no ids, the row read under the lock does (review pass 2).
  const b = r.before ?? null;
  const undone = decision === "reject" && b?.status === "accepted" && b.supersedingId
    ? { superseding: b.supersedingId, superseded: b.supersedingId === b.newerId ? b.olderId : b.newerId, written: b.pointerWritten }
    : null;
  return ok({
    id, decision, status: decision === "accept" ? "accepted" : "rejected", forced: force === true,
    previousStatus: b?.status ?? "pending", previousPointerWritten: undone?.written ?? null,
    supersedingId: r.superseding_id ?? undone?.superseding ?? null, supersededId: r.superseded_id ?? undone?.superseded ?? null,
    written: decision === "accept" ? r.written === true : null,
    cleared: decision === "reject" ? r.cleared === true : null,
    lapsed: r.lapsed ?? [],
    reviewer: r.reviewer === "no-114" ? null : r.reviewer ?? null, reviewerRecorded: r.reviewer !== "no-114",
    writersUnread: r.writers === "no-094", caller: principal.name,
  });
}

/**
 * A settled part's decision (SMD-4446 PR 3b-2): the status it left and the one it replaced, the time of the decision
 * it replaced (null: the part was undecided) and its own, which a caller passes back as `was_at` to decide the part
 * again, and who the row records as deciding it. `forced`: an accept that waived a moved text, as the row records it
 * (false where `force` was given and no text had moved).
 */
export type PartReview = {
  id: string; decision: "accept" | "reject"; status: "accepted" | "rejected";
  previousStatus: string; previousReviewedAt: string | null; reviewedAt: string; forced: boolean;
  /** The WRITER flag force waived on this accept, or none (PR 3b-5). `forced` is 171's, for a moved text alone: the part's row does not record this. */
  writerForced: PartWriterFlag | null;
  reviewer: Reviewer | null; caller: string;
};
export type PartReviewCode = "NOT_FOUND" | "REFUSED_REVIEW_ARGUMENT" | "REFUSED_PART_STALE_READ" | "REFUSED_PART_ALREADY_DECIDED" | "REFUSED_EDITED_SINCE" | "REFUSED_PART_WRITER" | "REFUSED";

/**
 * Accept or reject a settled part (SMD-4446 PR 3b-2), open to any write key, the key that recorded the part included
 * (the maintainer's answer of 2026-12-13: no bar, as a proposal's). The decision is 171's: it asks an actor, which
 * this passes from the key, and the decision its caller read, which this requires where SQL leaves it to the
 * caller: `was` always, and `was_at` with a decided status. An accepted part writes no thought.
 */
export async function reviewSettledPart(ctx: Ctx, principal: Principal, { id, decision, was, was_at: wasAt, note, force }: Input<"review_settled_part">): Promise<Outcome<PartReview, PartReviewCode>> {
  // The argument rules, each refused by name before the store is asked. 171 raises on the two about the time, which
  // would reach the caller as a fault.
  if (decision === "reject" && force === true) return refuse({ code: "REFUSED_REVIEW_ARGUMENT", retryable: false, problem: "force_on_reject" });
  const decided = was === "accepted" || was === "rejected";
  if (decided && wasAt === undefined) return refuse({ code: "REFUSED_REVIEW_ARGUMENT", retryable: false, problem: "was_at_missing" });
  if (!decided && wasAt !== undefined) return refuse({ code: "REFUSED_REVIEW_ARGUMENT", retryable: false, problem: "was_at_without_decision" });
  // A string that is no uuid names no part; the function's cast would raise it as a fault.
  if (!UUID_RE.test(id)) return refuse({ code: "NOT_FOUND", retryable: false, id });
  const r = await (await ctx.store()).reviewSettledPart({
    id, decision, note, force, was, ...(wasAt === undefined ? {} : { wasAt: isoTime(wasAt, false) ?? wasAt }), actor: actorOf(ctx, principal),
  });
  if (!r.ok) {
    switch (r.error) {
      case "NOT_FOUND": return refuse({ code: "NOT_FOUND", retryable: false, id });
      case "STALE_READ": {
        const status = r.status ?? "unknown";
        // The part already is what this decision would make it: another reviewer made the same decision since the
        // caller's read, and there is nothing to do (review pass 1: the refusal told the caller to read again and
        // pass the new read, which was then refused as a decision that repeats the status). Since the read only
        // where the caller read another status. One that read this status and gave another time is repeating the
        // decision with a time that is not its own, and nobody need have decided since (review pass 2: it was told
        // a reviewer had; and the two answers told a guessed time from the right one, at no cost to the guesser).
        // That is closed for a repeat. An accept without force of a decided part at a moved text still answers
        // EDITED_SINCE on the right time and a stale read on another, the part unchanged either way: 171 compares the
        // read before it reads the texts (review pass 3, which read this as closing every such case).
        if (status === (decision === "accept" ? "accepted" : "rejected")) return refuse({ code: "REFUSED_PART_ALREADY_DECIDED", retryable: false, id, status, sinceRead: status !== was });
        // The function gives the time of the part's decision too. It is not passed on: the caller reads the part
        // again, where the listing gives that time beside who decided and with what note.
        return refuse({ code: "REFUSED_PART_STALE_READ", retryable: false, id, status, sameStatus: status === was });
      }
      case "ALREADY_ACCEPTED": return refuse({ code: "REFUSED_PART_ALREADY_DECIDED", retryable: false, id, status: "accepted", sinceRead: false });
      case "ALREADY_REJECTED": return refuse({ code: "REFUSED_PART_ALREADY_DECIDED", retryable: false, id, status: "rejected", sinceRead: false });
      case "EDITED_SINCE": return refuse({ code: "REFUSED_EDITED_SINCE", retryable: false, id, olderEdited: r.olderEdited === true, newerEdited: r.newerEdited === true });
      // The store's own refusal (part-review.ts's guard), ahead of the function's: who wrote the showing thought.
      case "WRITER": if (r.writer) return refuse({ code: "REFUSED_PART_WRITER", retryable: false, id, status: r.status ?? "pending", shownBy: r.writer.shownBy, captureOnly: r.writer.captureOnly, lowerTrust: r.writer.lowerTrust, edited: r.edited === true });
        return refuse({ code: "REFUSED", retryable: false, error: "WRITER" });
      // ACTOR_REQUIRED among them: a key's name is the envelope's, so the function refusing it is this server's fault to show, not a rule the caller broke.
      default: return refuse({ code: "REFUSED", retryable: false, error: String(r.error) });
    }
  }
  return ok({
    id, decision, status: r.status, previousStatus: r.was, previousReviewedAt: r.wasAt, reviewedAt: r.reviewedAt, forced: r.forced,
    writerForced: r.writerForced ?? null,
    reviewer: r.reviewer, caller: principal.name,
  });
}

/** At most this many items are proposed from one capture: an extraction listing more is reading a list, not to-dos. */
const MAX_PROPOSED_PER_CAPTURE = 20;

/** An action item as 117 will read it (115's ob1_work_claim_text: control characters made spaces, the soft hyphen,
 * zero-width space, word joiner and byte-order mark deleted, white space collapsed, trimmed). */
const CLEANED_AWAY = new RegExp(`[${String.fromCharCode(0xad, 0x200b, 0x2060, 0xfeff)}]`, "g");
const cleanedAsItem = (s: string): string => s.replace(/\p{Cc}/gu, " ").replace(CLEANED_AWAY, "").replace(/\s+/gu, " ").trim();

/**
 * The extractor's action items as proposed open items (SMD-3665 PR 3a): one per distinct string as 117 reads it
 * (cleaned, case aside: its identity), non-blank and within its 1000 characters, at most 20, read from the captured
 * thought and opened by the capturing key, `proposed` (a write key confirms one; the maintainer, 2026-11-03).
 * Proposed once, for the thought this capture wrote: a re-capture's extraction may word them otherwise. Never fails
 * the capture: a refusal stops the rest (117's refusals of open_item — a key the registry did not attribute, a thought
 * not the key's — are the call's, not one text's), and a store that cannot open items (a brain before 117) is logged.
 * An item not proposed here is the backfill's (db/backfill-open-items.ts), which takes a thought holding none.
 * Review pass 1: moved here from core/items.ts (an import cycle), deduplicated and capped as 117 reads the texts.
 * Returns the ids of the items it opened, where the capture states the text's inferred priority (SMD-3670).
 */
async function proposeActionItems(ctx: Ctx, principal: Principal, thoughtId: string, metadata: Record<string, unknown>): Promise<string[]> {
  const scope = writerScope(principal);
  const raw = metadata.action_items;
  const opened: string[] = [];
  if (!scope || !Array.isArray(raw)) return opened;
  const seen = new Set<string>();
  const texts: string[] = [];
  for (const t of raw) {
    if (typeof t !== "string" || t.length > 4000) continue;
    const text = cleanedAsItem(t), key = text.toLowerCase();
    if (!text || text.length > 1000 || seen.has(key)) continue;
    seen.add(key);
    texts.push(text);
    if (texts.length === MAX_PROPOSED_PER_CAPTURE) break;
  }
  if (texts.length === 0) return opened;
  const store = await ctx.store();
  for (const text of texts) {
    try {
      const a = await store.openItem({ text, originThought: thoughtId, proposed: true, actor: actorOf(ctx, principal), scope });
      if (a.outcome === "refused") break;
      if (a.outcome === "opened" && a.item) opened.push(a.item.id);
    } catch (e) {
      if (e instanceof ItemRefused) continue;
      console.error(`capture: the action items of thought ${thoughtId} were not proposed as open items: ${(e as Error)?.message ?? e}`);
      break;
    }
  }
  return opened;
}

/**
 * The priority and due time a captured text states (SMD-3670), stated at tier 4, flagged inferred, by the capturing
 * key: on each open item this capture proposed from the thought, else on the thought itself, and for a fresh
 * capture alone (its caller's `existed === false`; both the maintainer's, 2026-11-09). Nothing ranks on it until the
 * measurement clears its bar (effective_priority's `count_inferred`). Never fails the capture: a refusal or a fault
 * is logged and the rest are not stated.
 *
 * A level cited for another item ("SMD-2627 (Medium)") and a due day that is a floor ("can't happen before 11-03") are
 * dropped only when the row's stamp says its writer is agent-kind (SMD-4226, the maintainer's choices). The stamp is
 * read only when either is marked; a writer of no kind, an importer, or a stamp that can't be read keeps both.
 */
async function stateInferred(ctx: Ctx, principal: Principal, thoughtId: string, items: string[], read: Inferred | null): Promise<void> {
  const scope = writerScope(principal);
  if (!scope || !inferredStatement(read)) return;
  let store: ThoughtStore;
  try {
    store = await ctx.store();
  } catch (e) {
    console.error(`capture: the inferred priority of thought ${thoughtId} was not stated: ${(e as Error)?.message ?? e}`);
    return;
  }
  let kind: string | null = null;
  if (read?.level?.cited || read?.due?.floored) {
    try {
      const row = await store.getThought(thoughtId);
      kind = typeof row?.metadata?.actor_kind === "string" ? (row.metadata.actor_kind as string) : null;
    } catch (e) {
      console.error(`capture: the writer of thought ${thoughtId} was not read, so its marked halves stand: ${(e as Error)?.message ?? e}`);
    }
  }
  const statement = inferredStatement(forWriter(read, kind));
  if (!statement) return;
  const targets = items.length ? items.map((key) => ({ kind: "item", key })) : [{ kind: "thought", key: thoughtId }];
  for (const { kind, key } of targets) {
    try {
      const a = await store.assertPriority({ kind, key, ...statement, inferred: true, actor: actorOf(ctx, principal), scope });
      if (a.outcome === "refused") {
        console.error(`capture: the inferred priority of thought ${thoughtId} was refused on ${kind} ${key}: ${a.code}`);
        break;
      }
    } catch (e) {
      console.error(`capture: the inferred priority of thought ${thoughtId} was not stated: ${(e as Error)?.message ?? e}`);
      break;
    }
  }
}
