#!/usr/bin/env bun
/**
 * test-egress.ts — what may leave the box for a model call (SMD-1903).
 *
 * The gate is one pure function, egress.ts's mayLeaveBox, and three diallers
 * call it before any request: embed.ts's providerCall, consolidate.ts's
 * judgePair, entities.ts's extractEntities. [1]–[4] hold the function: the
 * policy's parsing (a knob that does not parse fails closed), "local" as a
 * declaration and not a guess, every term unit, and a second opinion that can
 * only refuse. [5] holds the diallers against a stub that counts requests: a
 * refused call is a ProviderError of kind `egress` and the stub sees NOTHING.
 * [6] boots the real server under the default, deny, with the stub NOT
 * declared local and one key allowed by name: a capture under the other key
 * lands without a vector and says why, costs zero requests, and records the
 * decision on its audit row; a search is refused by name while the keyword
 * tool finds the row; an edit stores the new text vectorless; the allowed
 * key's capture reaches the stub. [9] stops the stub: a capture the gate
 * allows is saved without its vector all the same, its audit row carrying
 * both the gate's decision and `vector_failed` (SMD-2888).
 *
 * Mutants worth running: drop the gate from providerCall and [5] fails (the
 * stub sees the embedding request); make mayLeaveBox consult the second
 * opinion on a refused subject and [4] fails; read `local` off the hostname
 * and [2] fails; let mayLeaveBox read the allow terms under a policy that did
 * not parse and [3]'s SMD-4190 rows fail; read `topics` from an array of
 * strings only, or drop the rule for metadata that is no object, and [3]'s
 * SMD-4499 rows fail.
 *
 *   ../db/with-postgres.sh bun test-egress.ts
 */

import { SQL } from "bun";
import { childPort, createAssert, requireDatabaseUrl, stopOnCut } from "../db/test-support.ts";
import { bootBrain, mcpClient, quietPort, replyOf, stubAnswer, type McpClient } from "./test-support.ts";
import { hashKey } from "./auth.ts";
import {
  DEFAULT_EGRESS_MODE, decideCalls, describeEgress, flagOn, localKnob, mayLeaveBox, parseEgressTerms, refusesEverything, resolveEgressPolicy, termMatches,
  type EgressSubject,
} from "./egress.ts";
import { createEmbedder, providerCall, providerCallPrepared, ProviderError, resolveEmbedConfig } from "./embed.ts";
import { renderSearchThoughts } from "./render.ts";
import { setModelCallHook } from "./model-call.ts";
import { judgePair } from "./consolidate.ts";
import { extractEntities } from "./entities.ts";

const { assert, report, cut } = createAssert();
/** The REST cores and the MCP server's entry the suite starts, stopped if the run is cut by a signal or a throw (SMD-5490). */
const atCut = stopOnCut(cut);

const URL_ = requireDatabaseUrl("test-egress.ts");

const DIM = 768;
const EMB_MODEL = "nomic-embed-text";
const META_MODEL = "llama3.2";

// ── A stand-in provider that counts what reaches it ─────────────────────────
type Seen = { path: string; model: string; input?: string };
const seen: Seen[] = [];
// A named handler, so [9] can stop the stub and bring it back on its port.
const stubOpts = {
  fetch: stubAnswer({
    dim: DIM,
    metadata: { topics: ["stubbed"], type: "idea", people: [], verdict: "unrelated", supersedes: "unknown", confidence: 0.9, reason: "", entities: [], relations: [] },
    // A server's re-probe (SMD-2890) asks GET /models: an answer, not counted among the calls.
    answer: ({ path, body, request }) => {
      if (request.method !== "GET") seen.push({ path, model: body.model, input: body.input });
      return undefined;
    },
  }),
};
let stub = Bun.serve({ port: 0, ...stubOpts, hostname: "127.0.0.1" });
const STUB = `http://127.0.0.1:${stub.port}/v1`;
const HOST = `127.0.0.1:${stub.port}`;

console.log("\n[1] The policy: deny unless said otherwise, and a knob that does not parse fails closed");
{
  const unset = resolveEgressPolicy({});
  assert(unset.mode === "deny" && DEFAULT_EGRESS_MODE === "deny" && unset.configured === undefined, "unset: deny, and the row can say it was the default");
  assert(resolveEgressPolicy({ OB1_EGRESS_POLICY: "" }).configured === undefined && resolveEgressPolicy({ OB1_EGRESS_POLICY: "  " }).mode === "deny", "empty and whitespace are unset, as for every knob");
  assert(resolveEgressPolicy({ OB1_EGRESS_POLICY: " Allow " }).mode === "allow" && resolveEgressPolicy({ OB1_EGRESS_POLICY: "OFF" }).mode === "off", "the mode is trimmed and case-insensitive");
  const bad = resolveEgressPolicy({ OB1_EGRESS_POLICY: "maybe" });
  assert(bad.mode === "deny" && bad.configured === undefined && bad.problems.length === 1 && /OB1_EGRESS_POLICY: `maybe` is not one of deny, allow, off/.test(bad.problems[0]),
         `a mode outside the three is a problem and the gate is deny (${bad.problems[0]})`);
  const badTerm = resolveEgressPolicy({ OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "marker:#phi, nonsense, colour:red, actor:" });
  assert(badTerm.mode === "deny" && badTerm.configured === "allow", "a deny term that does not parse turns allow into deny — fail closed, never looser");
  assert(badTerm.problems.length === 3 && badTerm.problems.every((p) => p.startsWith("OB1_EGRESS_DENY: ")) && badTerm.deny.length === 1,
         `…naming each bad entry with its knob, and keeping the good one (${badTerm.problems.join(" | ")})`);
  const terms = parseEgressTerms(" actor:ChatGPT , marker:phi:yes ,, type:reference ", "X");
  assert(terms.problems.length === 0 && terms.terms.length === 3 && terms.terms[1].value === "phi:yes" && terms.terms[0].value === "ChatGPT",
         "terms are trimmed, empty entries skipped, a colon inside the value kept, the value kept as written");
  assert(flagOn("1") && flagOn(" on ") && flagOn("TRUE") && flagOn("yes") && !flagOn("0") && !flagOn("") && !flagOn(undefined) && !flagOn("local"),
         "the local flags read 1/on/true/yes and nothing else");
}

console.log("\n[2] Local is declared, not guessed — a loopback base with the flag unset is remote to the gate");
{
  const guessable = ["http://127.0.0.1:11434/v1", "http://localhost:11434/v1", "http://host.containers.internal:11434/v1", "http://ollama:11434/v1", "http://192.168.1.20:11434/v1"];
  for (const base of guessable) {
    const cfg = resolveEmbedConfig({ OB1_LLM_BASE_URL: base });
    assert(cfg.embeddings.local === false && cfg.chat.local === false, `${base} with OB1_LLM_LOCAL unset is NOT local`);
    assert(!mayLeaveBox({ kind: "capture" }, cfg.embeddings, cfg.egress).allowed, `…and under the default the gate refuses a capture to it`);
  }
  const declared = resolveEmbedConfig({ OB1_LLM_BASE_URL: "https://openrouter.ai/api/v1", OB1_LLM_LOCAL: "1" });
  assert(declared.embeddings.local && declared.chat.local, "OB1_LLM_LOCAL=1 declares the embeddings endpoint, and the chat endpoint that IS it");
  const d = mayLeaveBox({ kind: "capture" }, declared.embeddings, declared.egress);
  assert(d.allowed && d.rule === "local" && /declared local/.test(d.reason), `a declared endpoint is allowed by the local rule whatever the policy (${d.rule})`);
  assert(mayLeaveBox({ kind: "capture" }, declared.embeddings, resolveEgressPolicy({ OB1_EGRESS_POLICY: "deny", OB1_EGRESS_ALLOW: "actor:nobody" })).allowed,
         "…under deny with no matching term too: the gate does not apply to the box");

  // A chat endpoint of its own has its own declaration; one at the same base inherits.
  const split = resolveEmbedConfig({ OB1_LLM_BASE_URL: "http://127.0.0.1:11434/v1", OB1_LLM_LOCAL: "1", OB1_CHAT_BASE_URL: "https://openrouter.ai/api/v1", OB1_CHAT_API_KEY: "k" });
  assert(split.embeddings.local && !split.chat.local, "a different chat base does not inherit OB1_LLM_LOCAL");
  assert(resolveEmbedConfig({ OB1_LLM_BASE_URL: "http://a:1/v1", OB1_CHAT_BASE_URL: "http://b:1/v1", OB1_CHAT_LOCAL: "on" }).chat.local === true, "OB1_CHAT_LOCAL declares it");
  const sameBase = resolveEmbedConfig({ OB1_LLM_BASE_URL: "http://a:1/v1", OB1_LLM_LOCAL: "1", OB1_CHAT_BASE_URL: "http://a:1/v1/", OB1_CHAT_API_KEY: "k" });
  assert(sameBase.chat !== sameBase.embeddings && sameBase.chat.local === true, "the same base with its own key is its own endpoint and inherits the declaration — one box");
  assert(localKnob(split, "chat") === "OB1_CHAT_LOCAL" && localKnob(sameBase, "chat") === "OB1_LLM_LOCAL" && localKnob(split, "embeddings") === "OB1_LLM_LOCAL",
         "the knob a row names is the one that would declare that endpoint");
  // Either knob declares the shared endpoint (first review pass: OB1_CHAT_LOCAL
  // alone was discarded on it, every call refused, no row saying why).
  const chatOnly = resolveEmbedConfig({ OB1_LLM_BASE_URL: "http://a:1/v1", OB1_CHAT_LOCAL: "1" });
  assert(chatOnly.chat === chatOnly.embeddings && chatOnly.embeddings.local === true, "OB1_CHAT_LOCAL alone declares the one shared endpoint, for both calls");
  assert(chatOnly.embeddings.declaredBy === "OB1_CHAT_LOCAL" && localKnob(chatOnly, "embeddings") === "OB1_CHAT_LOCAL" && localKnob(chatOnly, "chat") === "OB1_CHAT_LOCAL",
         "…and the endpoint carries the knob that declared it, so every banner names OB1_CHAT_LOCAL and not the one the operator did not set");
  assert(declared.embeddings.declaredBy === "OB1_LLM_LOCAL" && resolveEmbedConfig({ OB1_LLM_BASE_URL: "http://a:1/v1" }).embeddings.declaredBy === undefined, "declaredBy names OB1_LLM_LOCAL when it did, and is absent when nothing declared");
  const chatOwnKey = resolveEmbedConfig({ OB1_LLM_BASE_URL: "http://a:1/v1", OB1_CHAT_BASE_URL: "http://a:1/v1", OB1_CHAT_API_KEY: "k", OB1_CHAT_LOCAL: "1" });
  assert(chatOwnKey.chat.local && !chatOwnKey.embeddings.local && localKnob(chatOwnKey, "chat") === "OB1_CHAT_LOCAL" && localKnob(chatOwnKey, "embeddings") === "OB1_LLM_LOCAL",
         "…while a same-base chat endpoint with its own key declared by OB1_CHAT_LOCAL is named by that knob, and the undeclared embeddings one by its own");
}

console.log("\n[3] The rules: every unit under deny and allow, with the reason naming the knob and the term");
{
  const remote = { base: "https://openrouter.ai/api/v1", local: false };
  const deny = resolveEgressPolicy({});
  const subject: EgressSubject = { kind: "capture", actor: "ChatGPT", metadata: { source: "mcp", type: "reference", topics: ["Public", "ob1"] }, content: "Notes #public in Daemonic Brain" };

  const refused = mayLeaveBox(subject, remote, deny);
  assert(!refused.allowed && refused.rule === "no-allow-term" && /OB1_EGRESS_POLICY=deny \(the default\) and no OB1_EGRESS_ALLOW term matches this capture \(none set\) — the text was not sent to openrouter\.ai/.test(refused.reason),
         `deny with no terms refuses, naming the default and the host (${refused.reason})`);
  for (const [term, hits] of [["actor:chatgpt", true], ["actor:other", false], ["source:MCP", true], ["source:linear", false], ["type:reference", true], ["type:task", false], ["topic:public", true], ["topic:private", false], ["marker:#PUBLIC", true], ["marker:#phi", false]] as [string, boolean][]) {
    const policy = resolveEgressPolicy({ OB1_EGRESS_ALLOW: term });
    const d = mayLeaveBox(subject, remote, policy);
    assert(d.allowed === hits && (hits ? d.rule === "allow-term" && d.reason.includes(`OB1_EGRESS_ALLOW ${term}`) : d.rule === "no-allow-term"),
           `deny + OB1_EGRESS_ALLOW=${term}: ${hits ? "allowed by the term, which the reason names" : "refused"}`);
    const inverse = mayLeaveBox(subject, remote, resolveEgressPolicy({ OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: term }));
    assert(inverse.allowed === !hits && (hits ? inverse.rule === "deny-term" && inverse.reason.includes(`OB1_EGRESS_DENY ${term}`) : inverse.rule === "no-deny-term"),
           `allow + OB1_EGRESS_DENY=${term}: ${hits ? "refused by the term" : "allowed"}`);
  }
  // `source` gates on whatever subject CARRIES the label, of any kind — the
  // value is the row's own, written by the server (SMD-1941). db/sync-linear.ts
  // writes an authoritative `source` on its CAPTURE of a Linear issue, so a
  // source: term gates that capture; the gate does not branch on kind.
  assert(termMatches({ unit: "source", value: "linear" }, { kind: "capture", actor: "linear-sync", metadata: { source: "linear" }, content: "an issue" }) === true,
         "a capture subject that CARRIES a source (db/sync-linear.ts's, authoritative) is gated by a source: term — the gate does not branch on kind");
  // capture_thought keeps its caller-CLAIMED source OFF the subject (index.ts),
  // so no source: term can match it — the dodge is closed at the call site.
  assert(termMatches({ unit: "source", value: "linear" }, { kind: "capture", actor: "mcp-key", content: "a thought" }) === false,
         "a capture subject with NO source is matched by no source: term — capture_thought omits the caller's claim (SMD-1941)");
  // SMD-4499 — metadata not in the usual shape, which a raw writer or an old
  // importer leaves. Mutants: read topics from an array of strings only and
  // the string and nested rows fail; drop the unreadable-metadata rule and the
  // JSON-string rows leave under a deny term and are released by an allow term.
  {
    const topicHealth = { unit: "topic", value: "health" } as const;
    const withTopics = (topics: unknown): EgressSubject => ({ kind: "re-embed", metadata: { source: "import", topics }, content: "a note on sleep" });
    assert(termMatches(topicHealth, withTopics("Health")) && termMatches(topicHealth, withTopics(" health ")), "a topics value given as a string is one topic, case-insensitive and trimmed");
    assert(termMatches(topicHealth, withTopics([["health"]])) && termMatches(topicHealth, withTopics(["work", ["sleep", "HEALTH"]])), "…and an array holding arrays of strings is read one level down");
    assert(!termMatches(topicHealth, withTopics([[["health"]]])) && !termMatches(topicHealth, withTopics({ health: true })) && !termMatches(topicHealth, withTopics([1, null, { t: "health" }])) && !termMatches(topicHealth, withTopics("healthy")),
           "…but nothing deeper, no object, no non-string and no substring names the topic");
    const denyHealth = resolveEgressPolicy({ OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "topic:health" });
    for (const [shape, topics] of [["a string", "health"], ["nested one level", [["health"]]], ["an array, as before", ["health"]]] as [string, unknown][]) {
      const d = mayLeaveBox(withTopics(topics), remote, denyHealth);
      assert(!d.allowed && d.rule === "deny-term" && d.reason.includes("OB1_EGRESS_DENY topic:health"), `allow + OB1_EGRESS_DENY=topic:health refuses a thought whose topics are ${shape} (${JSON.stringify(topics)}: ${d.rule})`);
    }
    const tooDeep = mayLeaveBox(withTopics([[["health"]]]), remote, denyHealth);
    assert(tooDeep.allowed && tooDeep.rule === "no-deny-term", `…and topics two levels down are not read (${tooDeep.rule})`);
    assert(mayLeaveBox(withTopics("health"), remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "topic:health" })).allowed, "under deny, an allow topic: term releases a thought whose topics are a string too");

    // Metadata that is no object: its units are unknown, so every deny term
    // refuses it and no allow term releases it, whatever the term's unit.
    const asMeta = (m: unknown) => m as Record<string, unknown>;
    const encoded: EgressSubject = { kind: "re-embed", actor: "chatgpt", metadata: asMeta(JSON.stringify({ source: "import", topics: ["health"] })), content: "a note #public on sleep" };
    for (const term of ["topic:health", "source:linear", "type:task", "actor:nobody", "marker:#phi", "plugin:x"]) {
      const d = mayLeaveBox(encoded, remote, resolveEgressPolicy({ OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: term }));
      assert(!d.allowed && d.rule === "unreadable-metadata" && /metadata could not be read \(it is a string, not a JSON object\)/.test(d.reason) && d.reason.includes(term) && /not sent to openrouter\.ai/.test(d.reason),
             `allow + OB1_EGRESS_DENY=${term}: a thought whose metadata is a JSON string is refused, and the reason says the metadata could not be read (${d.reason})`);
    }
    for (const term of ["actor:chatgpt", "marker:#public", "topic:health", "source:import", "actor:chatgpt,marker:#public,topic:health,source:import"]) {
      const d = mayLeaveBox(encoded, remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: term }));
      assert(!d.allowed && d.rule === "unreadable-metadata" && /OB1_EGRESS_POLICY=deny \(the default\)/.test(d.reason) && /metadata could not be read/.test(d.reason) && /no OB1_EGRESS_ALLOW term releases it/.test(d.reason),
             `deny + OB1_EGRESS_ALLOW=${term}: no allow term releases it, whatever its unit (${d.reason})`);
    }
    for (const [what, m] of [["a number", 7], ["a boolean", true], ["an array", [{ topics: ["health"] }]]] as [string, unknown][]) {
      const s: EgressSubject = { ...encoded, metadata: asMeta(m) };
      const held = mayLeaveBox(s, remote, resolveEgressPolicy({ OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "type:task" }));
      const kept = mayLeaveBox(s, remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:chatgpt" }));
      assert(!held.allowed && held.rule === "unreadable-metadata" && held.reason.includes(`it is ${what}`) && !kept.allowed && kept.rule === "unreadable-metadata",
             `metadata that is ${what} is unreadable too: refused by a deny term, not released by an allow term (${held.reason})`);
    }
    let askedUnreadable = 0;
    assert(!mayLeaveBox(encoded, remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:chatgpt" }), () => { askedUnreadable++; return { sensitive: false }; }).allowed && askedUnreadable === 0,
           "…and the refusal is not put to the second opinion");
    const noTerms = mayLeaveBox(encoded, remote, resolveEgressPolicy({ OB1_EGRESS_POLICY: "allow" }));
    const offEncoded = mayLeaveBox(encoded, remote, resolveEgressPolicy({ OB1_EGRESS_POLICY: "off" }));
    const nearEncoded = mayLeaveBox(encoded, { ...remote, local: true }, resolveEgressPolicy({ OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "topic:health" }));
    const nearDeny = mayLeaveBox(encoded, { ...remote, local: true }, resolveEgressPolicy({}));
    assert(noTerms.allowed && noTerms.rule === "no-deny-term" && offEncoded.allowed && offEncoded.rule === "off" && nearEncoded.allowed && nearEncoded.rule === "local" && nearDeny.allowed && nearDeny.rule === "local",
           `allow with no deny term still sends it, off sends everything, and a local endpoint is never refused (${noTerms.rule}, ${offEncoded.rule}, ${nearEncoded.rule}, ${nearDeny.rule})`);
    const nearAndFar = resolveEmbedConfig({ OB1_LLM_BASE_URL: "http://127.0.0.1:1/v1", OB1_LLM_LOCAL: "1", OB1_CHAT_BASE_URL: "https://openrouter.ai/api/v1" });
    const recorded = decideCalls(encoded, nearAndFar, resolveEgressPolicy({ OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "topic:health" }));
    assert(recorded.embeddings.rule === "local" && recorded.chat.rule === "unreadable-metadata" && recorded.record?.chat?.rule === "unreadable-metadata" && recorded.record.chat.allowed === false,
           `decideCalls records the rule for the endpoint it refused (${JSON.stringify(recorded.record)})`);

    // The usual metadata, and none, are answered as before.
    const usual: EgressSubject = { kind: "re-embed", actor: "chatgpt", metadata: { source: "import", type: "idea", topics: ["health"] }, content: "a note on sleep" };
    const bare: EgressSubject = { kind: "re-embed", actor: "chatgpt", content: "a note on sleep" };
    const nulled: EgressSubject = { ...bare, metadata: asMeta(null) };
    const usualHeld = mayLeaveBox(usual, remote, denyHealth);
    const usualOut = mayLeaveBox(usual, remote, resolveEgressPolicy({ OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "topic:work" }));
    const usualByActor = mayLeaveBox(usual, remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:chatgpt" }));
    assert(!usualHeld.allowed && usualHeld.rule === "deny-term" && usualOut.allowed && usualOut.rule === "no-deny-term" && usualByActor.allowed && usualByActor.rule === "allow-term",
           `the usual metadata: refused by the deny term naming its topic, sent under one that names none, released by an allow term (${usualHeld.rule}, ${usualOut.rule}, ${usualByActor.rule})`);
    for (const [name, s] of [["no metadata", bare], ["null metadata", nulled]] as const) {
      const out = mayLeaveBox(s, remote, denyHealth);
      const byActor = mayLeaveBox(s, remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:chatgpt" }));
      const held = mayLeaveBox(s, remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "topic:health" }));
      const byKey = mayLeaveBox(s, remote, resolveEgressPolicy({ OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "actor:chatgpt" }));
      assert(out.allowed && out.rule === "no-deny-term" && byActor.allowed && byActor.rule === "allow-term" && !held.allowed && held.rule === "no-allow-term" && !byKey.allowed && byKey.rule === "deny-term",
             `${name}: a row-unit deny term does not match it, an actor: allow term releases it, a topic: allow term does not, an actor: deny term holds it — as before (${out.rule}, ${byActor.rule}, ${held.rule}, ${byKey.rule})`);
    }
  }
  assert(termMatches({ unit: "actor", value: "a" }, { kind: "query" }) === false && termMatches({ unit: "marker", value: "a" }, { kind: "query" }) === false, "an absent unit matches nothing");
  const off = mayLeaveBox(subject, remote, resolveEgressPolicy({ OB1_EGRESS_POLICY: "off" }));
  assert(off.allowed && off.rule === "off" && /the gate is off/.test(off.reason), "off allows and says so");
  const closed = mayLeaveBox(subject, remote, resolveEgressPolicy({ OB1_EGRESS_POLICY: "off", OB1_EGRESS_ALLOW: "junk" }));
  assert(!closed.allowed && /did not parse/.test(closed.reason) && /fails closed/.test(closed.reason), "off with a term that does not parse is deny, and the reason says the policy did not parse");
  const first = mayLeaveBox(subject, remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:nobody,type:reference,topic:public" }));
  assert(first.allowed && first.reason.includes("type:reference"), "the first matching term is the one named");

  // The record a write carries: one entry per endpoint not declared local, and none at all when both are.
  const cfg = resolveEmbedConfig({ OB1_LLM_BASE_URL: "http://127.0.0.1:1/v1", OB1_LLM_LOCAL: "1", OB1_CHAT_BASE_URL: "https://openrouter.ai/api/v1", OB1_CHAT_API_KEY: "k", OB1_EGRESS_ALLOW: "actor:chatgpt" });
  const both = decideCalls(subject, cfg, cfg.egress);
  assert(both.embeddings.rule === "local" && both.chat.rule === "allow-term", "decideCalls judges each endpoint on its own");
  assert(both.record !== undefined && both.record.embeddings === undefined && both.record.chat?.to === "openrouter.ai" && both.record.chat.allowed === true && both.record.chat.rule === "allow-term" && both.record.policy === "deny",
         `…and records only the endpoint that was judged (${JSON.stringify(both.record)})`);
  const local = resolveEmbedConfig({ OB1_LLM_BASE_URL: "http://127.0.0.1:1/v1", OB1_LLM_LOCAL: "1" });
  assert(decideCalls(subject, local, local.egress).record === undefined, "both declared local: nothing was judged, nothing is recorded");
  assert(/declared local \(OB1_LLM_LOCAL\)/.test(describeEgress(local.embeddings, local.egress, "OB1_LLM_LOCAL")) && /no terms: every call is refused/.test(describeEgress(cfg.chat, resolveEgressPolicy({}), "OB1_CHAT_LOCAL")),
         "describeEgress says what a banner needs");

  // A policy that does not parse refuses everything to an endpoint not
  // declared local, whatever terms did parse (SMD-4190): its mode is deny, and
  // deny used to read the allow terms that parsed, so a typo in the mode let
  // the allowed key's captures and the allowed plugin's calls leave while
  // refusesEverything, preflight and .env.example said nothing did.
  const chatgpt: EgressSubject = { kind: "capture", actor: "ChatGPT", content: "a note" };
  const ingest: EgressSubject = { kind: "plugin", actor: "k", plugin: "smart-ingest", content: "a row it read" };
  const typoActor = resolveEgressPolicy({ OB1_EGRESS_POLICY: "alow", OB1_EGRESS_ALLOW: "actor:chatgpt" });
  const typoPlugin = resolveEgressPolicy({ OB1_EGRESS_POLICY: "alow", OB1_EGRESS_ALLOW: "plugin:smart-ingest" });
  const badAllow = resolveEgressPolicy({ OB1_EGRESS_POLICY: "deny", OB1_EGRESS_ALLOW: "actor:chatgpt, colour:red" });
  const badDeny = resolveEgressPolicy({ OB1_EGRESS_POLICY: "deny", OB1_EGRESS_ALLOW: "actor:chatgpt", OB1_EGRESS_DENY: "junk" });
  assert(typoActor.allow.length === 1 && typoPlugin.allow.length === 1 && badAllow.allow.length === 1 && badDeny.allow.length === 1 && [typoActor, typoPlugin, badAllow, badDeny].every((p) => p.problems.length === 1 && p.mode === "deny"),
         "each policy below has one problem, and the allow term beside it parsed");
  const byActor = mayLeaveBox(chatgpt, remote, typoActor);
  assert(!byActor.allowed && byActor.rule === "unparsed" && /did not parse \(OB1_EGRESS_POLICY: `alow` is not one of deny, allow, off\)/.test(byActor.reason) && /fails closed/.test(byActor.reason) && !/OB1_EGRESS_ALLOW|actor:chatgpt/.test(byActor.reason),
         `a bad mode with a parsed actor: allow term refuses that actor's capture, naming the problem and no allow term (${byActor.reason})`);
  const byPlugin = mayLeaveBox(ingest, remote, typoPlugin);
  assert(!byPlugin.allowed && byPlugin.rule === "unparsed" && /`alow`/.test(byPlugin.reason) && !/OB1_EGRESS_ALLOW|plugin:smart-ingest/.test(byPlugin.reason),
         `…and with a parsed plugin: allow term, that plugin's call (${byPlugin.reason})`);
  const byGoodTerm = mayLeaveBox(chatgpt, remote, badAllow);
  assert(!byGoodTerm.allowed && byGoodTerm.rule === "unparsed" && /OB1_EGRESS_ALLOW: `colour:red` is not unit:value/.test(byGoodTerm.reason) && !byGoodTerm.reason.includes("actor:chatgpt"),
         `a good mode with one bad allow term beside a good one refuses what the good one names (${byGoodTerm.reason})`);
  const byBadDeny = mayLeaveBox(chatgpt, remote, badDeny);
  assert(!byBadDeny.allowed && byBadDeny.rule === "unparsed" && /OB1_EGRESS_DENY: `junk`/.test(byBadDeny.reason) && !/OB1_EGRESS_ALLOW|actor:chatgpt/.test(byBadDeny.reason),
         `…and so does a bad deny term beside a good allow term, naming no allow term (${byBadDeny.reason})`);
  const both2 = resolveEgressPolicy({ OB1_EGRESS_POLICY: "alow", OB1_EGRESS_ALLOW: "actor:chatgpt,plugin:smart-ingest" });
  assert(!mayLeaveBox(chatgpt, remote, both2).allowed && !mayLeaveBox(ingest, remote, both2).allowed, "the ticket's own example: neither chatgpt's capture nor smart-ingest's call leaves");
  let asked2 = 0;
  assert(!mayLeaveBox(chatgpt, remote, typoActor, () => { asked2++; return { sensitive: false }; }).allowed && asked2 === 0, "…and the second opinion is not asked, so it has no way to say yes");
  for (const [name, p] of [["a bad mode", both2], ["a bad allow term", badAllow], ["a bad deny term", badDeny]] as const) {
    const near = mayLeaveBox(chatgpt, { ...remote, local: true }, p);
    const nearCall = mayLeaveBox(ingest, { ...remote, local: true }, p);
    assert(near.allowed && near.rule === "local" && nearCall.allowed && nearCall.rule === "local" && refusesEverything({ ...remote, local: true }, p) === null,
           `under ${name}, an endpoint declared local is still never refused`);
  }
  const split2 = decideCalls(chatgpt, cfg, typoActor);
  assert(split2.embeddings.allowed && split2.embeddings.rule === "local" && !split2.chat.allowed && split2.chat.rule === "unparsed" && split2.record?.chat?.rule === "unparsed" && split2.record.embeddings === undefined,
         `decideCalls: the local endpoint is called, the remote one refused, and the record names the rule (${JSON.stringify(split2.record)})`);
  const banner = describeEgress(cfg.chat, both2, "OB1_CHAT_LOCAL");
  assert(/did not parse/.test(banner) && /every call to openrouter\.ai is refused/.test(banner) && !/actor:chatgpt|plugin:smart-ingest|only under OB1_EGRESS_ALLOW/.test(banner),
         `describeEgress says every call is refused and names no parsed term as a way out (${banner})`);
  const refusedSearch = renderSearchThoughts({ ok: false, refusal: { code: "REFUSED_EGRESS", retryable: false, rule: byActor.rule, reason: byActor.reason, actor: "chatgpt" } }, false);
  const searchText = refusedSearch.content[0].text;
  assert(/did not parse/.test(searchText) && /corrects the egress knobs the reason names/.test(searchText) && !/OB1_EGRESS_ALLOW=actor:/.test(searchText),
         `a refused search under it offers no allow term as the way through (${searchText})`);
  // The same terms under a mode that parses behave as before.
  const parsed = resolveEgressPolicy({ OB1_EGRESS_POLICY: "deny", OB1_EGRESS_ALLOW: "actor:chatgpt,plugin:smart-ingest" });
  const fine = mayLeaveBox(chatgpt, remote, parsed);
  const fineCall = mayLeaveBox(ingest, remote, parsed);
  assert(parsed.problems.length === 0 && fine.allowed && fine.rule === "allow-term" && fine.reason.includes("actor:chatgpt") && fineCall.allowed && fineCall.rule === "allow-term" && fineCall.reason.includes("plugin:smart-ingest"),
         "a policy that parses, with the same terms, lets that actor's capture and that plugin's call out, as before");
  assert(mayLeaveBox({ kind: "capture", actor: "other" }, remote, parsed).rule === "no-allow-term" && /only under OB1_EGRESS_ALLOW \(actor:chatgpt, plugin:smart-ingest\)/.test(describeEgress(cfg.chat, parsed, "OB1_CHAT_LOCAL")),
         "…refuses what no term names, and its banner names the terms");

  // The refusal no row can escape, which a worker reads before claiming.
  const blanket = refusesEverything(remote, resolveEgressPolicy({}));
  assert(blanket !== null && /OB1_EGRESS_POLICY=deny \(the default\) with no OB1_EGRESS_ALLOW term, and openrouter\.ai is not declared local — every call is refused/.test(blanket), `deny with no terms refuses everything, and says so (${blanket})`);
  assert(/did not parse/.test(refusesEverything(remote, resolveEgressPolicy({ OB1_EGRESS_POLICY: "off", OB1_EGRESS_DENY: "junk" })) ?? ""), "…as does a policy that did not parse, whatever its mode");
  assert(refusesEverything(remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:x" })) === null && refusesEverything(remote, resolveEgressPolicy({ OB1_EGRESS_POLICY: "allow" })) === null && refusesEverything(remote, resolveEgressPolicy({ OB1_EGRESS_POLICY: "off" })) === null,
         "a term, allow or off might let a row through, so nothing is refused up front");
  assert(refusesEverything({ ...remote, local: true }, resolveEgressPolicy({})) === null, "a declared endpoint is never refused up front");
  // A pass with no worker key carries no actor: allow terms over actor alone
  // can match nothing it sends, and the worker is told before claiming.
  const passUnits = ["source", "type", "topic", "marker"] as const;
  const actorOnly = refusesEverything(remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:chatgpt" }), passUnits);
  assert(actorOnly !== null && /every OB1_EGRESS_ALLOW term \(actor:chatgpt\) names a unit this caller never carries \(it carries source, type, topic, marker\)/.test(actorOnly),
         `allow terms over a unit the caller never carries refuse everything up front (${actorOnly})`);
  assert(refusesEverything(remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:chatgpt,type:idea" }), passUnits) === null, "…one reachable term is enough");
  assert(refusesEverything(remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:chatgpt" })) === null, "…and a keyed caller, the default KEYED_UNITS (the server), is not refused up front");

  // The plugin unit names a plugin's model call (SMD-2690 PR 3a) and nothing
  // else: not a capture's actor, not a row's source, not a search's text —
  // the same name in another unit is another subject.
  const pluginX = { unit: "plugin", value: "x" } as const;
  assert(termMatches(pluginX, { kind: "plugin", actor: "k", plugin: "X" }), "a plugin: term matches its plugin's call, case-insensitive");
  assert(!termMatches(pluginX, { kind: "capture", actor: "x", content: "x", metadata: { source: "x", type: "x", topics: ["x"] } }) && !termMatches(pluginX, { kind: "re-embed", metadata: { source: "x" } }) && !termMatches(pluginX, { kind: "query", actor: "x", content: "x" }),
         "…and nothing else: not a capture whose actor, source or text is the name, not a pass's row, not a search");
  const heldRow = mayLeaveBox({ kind: "re-embed", metadata: { source: "x" } }, remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "plugin:x" }));
  assert(!heldRow.allowed && heldRow.rule === "no-allow-term", `under deny, a plugin: term lets no row out, though the row's source is the plugin's name (${heldRow.reason})`);
  // Under deny a plugin's call is released by a plugin: term alone — not by its caller's actor: term, nor a marker
  // its text carries, which still release that key's captures; under allow its actor: or a marker: deny term holds it.
  const callAs = { kind: "plugin", actor: "k", plugin: "x", content: "a #public row" } as const;
  const byKey = mayLeaveBox(callAs, remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:k,marker:#public" }));
  assert(!byKey.allowed && byKey.rule === "no-allow-term" && /only a plugin: term releases a plugin's call/.test(byKey.reason)
         && mayLeaveBox({ kind: "capture", actor: "k", content: "a #public row" }, remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:k" })).allowed
         && mayLeaveBox(callAs, remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:k,plugin:x" })).allowed,
         `under deny an actor: or marker: term does not release a plugin's call, though it releases the key's capture; plugin: does (${byKey.reason})`);
  assert(!mayLeaveBox(callAs, remote, resolveEgressPolicy({ OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "actor:k" })).allowed
         && !mayLeaveBox(callAs, remote, resolveEgressPolicy({ OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "marker:#public" })).allowed,
         "…and under allow the caller's actor: or a marker: deny term holds it");
  const pluginOnly = refusesEverything(remote, resolveEgressPolicy({ OB1_EGRESS_ALLOW: "plugin:x" }));
  assert(pluginOnly !== null && /plugin:x\) names a unit this caller never carries/.test(pluginOnly), `…and a keyed caller is refused up front when plugin: terms are all there are (${pluginOnly})`);
}

console.log("\n[4] A second opinion can only refuse — it is never asked about a refused subject, and a hook that throws refuses");
{
  const remote = { base: "https://openrouter.ai/api/v1", local: false };
  const subject: EgressSubject = { kind: "capture", actor: "open", content: "patient X" };
  const allowing = resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:open" });
  let asked = 0;
  const saysSensitive = () => { asked++; return { sensitive: true, reason: "looks like a chart" }; };
  const saysFine = () => { asked++; return { sensitive: false }; };

  const tightened = mayLeaveBox(subject, remote, allowing, saysSensitive);
  assert(!tightened.allowed && tightened.rule === "second-opinion" && /looks like a chart/.test(tightened.reason) && asked === 1, "an allowed subject the hook calls sensitive is refused, with the hook's reason");
  asked = 0;
  assert(mayLeaveBox(subject, remote, allowing, saysFine).allowed && asked === 1, "…and one it calls fine stays allowed");

  // The reverse: a refused subject, a hook that would allow it. Never asked.
  asked = 0;
  const refused = mayLeaveBox(subject, remote, resolveEgressPolicy({}), saysFine);
  assert(!refused.allowed && refused.rule === "no-allow-term" && asked === 0, "a refused subject stays refused and the hook is not even consulted — it has no way to say yes");
  const thrown = mayLeaveBox(subject, remote, allowing, () => { throw new Error("model down"); });
  assert(!thrown.allowed && thrown.rule === "second-opinion" && /model down/.test(thrown.reason), "a hook that throws refuses: could not decide is not yes");
  asked = 0;
  assert(mayLeaveBox(subject, { ...remote, local: true }, resolveEgressPolicy({}), saysSensitive).allowed && asked === 0, "a declared-local endpoint is not judged at all — the text is not leaving");
}

console.log("\n[5] The diallers refuse BEFORE the request: the stub sees nothing under deny, and everything once declared or allowed");
{
  const requests = () => seen.length;
  const gated = resolveEmbedConfig({ OB1_LLM_BASE_URL: STUB, OB1_EMBEDDING_MODEL: EMB_MODEL, OB1_EMBEDDING_DIM: String(DIM), OB1_METADATA_MODEL: META_MODEL });
  const embedder = createEmbedder(() => gated);
  const subject: EgressSubject = { kind: "capture", actor: "gated", content: "a thought" };
  const kindOf = async (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (e instanceof ProviderError ? e.kind : (e as Error).message));

  const before = requests();
  assert(await kindOf(providerCall(gated, "/embeddings", { model: EMB_MODEL, input: "x" }, subject)) === "egress", "providerCall: an embeddings call is a ProviderError of kind egress");
  assert(await kindOf(providerCall(gated, "/chat/completions", { model: META_MODEL, messages: [] }, subject)) === "egress", "…and a chat call");
  assert(await kindOf(embedder.embedCapture("short", subject)) === "egress", "embedCapture: refused");
  assert(await kindOf(embedder.embedCapture(`long ${"word ".repeat(3000)}`, subject)) === "egress", "…a long capture too — the windows are refused on the same rule, so no head window stands in");
  assert(await kindOf(embedder.getEmbedding("a query", { kind: "query", actor: "gated" }, "query")) === "egress", "getEmbedding: a query is refused");
  assert(await kindOf(judgePair({ content: "older", createdAt: null }, { content: "newer", createdAt: null }, gated)) === "egress", "judgePair: refused");
  assert(await kindOf(extractEntities("Ada met Grace", gated, undefined, { kind: "extraction" })) === "egress", "extractEntities: refused");
  let msg = "";
  try { await providerCall(gated, "/embeddings", { model: EMB_MODEL, input: "x" }, subject); } catch (e) { msg = (e as Error).message; }
  assert(msg.startsWith(`Embeddings request to ${STUB} refused by the egress gate: OB1_EGRESS_POLICY=deny (the default)`), `the message names the call, the endpoint and the rule (${msg.slice(0, 120)})`);
  assert(requests() === before, `…and the stub saw NO request for any of them (${requests() - before})`);

  // A pair is refused when EITHER side may not leave.
  const byType = resolveEmbedConfig({ OB1_LLM_BASE_URL: STUB, OB1_METADATA_MODEL: META_MODEL, OB1_EGRESS_ALLOW: "type:reference" });
  assert(await kindOf(judgePair({ content: "a", createdAt: null, metadata: { type: "reference" } }, { content: "b", createdAt: null, metadata: { type: "person_note" } }, byType)) === "egress",
         "judgePair: one side allowed and one not is refused — the more restricted row decides for the pair");
  assert(await kindOf(judgePair({ content: "a", createdAt: null, metadata: { type: "reference" } }, { content: "b", createdAt: null, metadata: { type: "reference" } }, byType)) === "ok" && requests() === before + 1,
         "…and both allowed is one request");
  // A call carrying several rows (lint-sweep's Tier 3, SMD-3318 PR 2b) names each: one refused refuses the call, every
  // one allowed is one request, and a list naming none is refused before the request too.
  const rows = (...types: string[]): EgressSubject[] => types.map((type) => ({ kind: "lint", metadata: { type }, content: `a ${type}` }));
  const chat = { model: META_MODEL, messages: [] };
  const r0 = requests();
  const mixed = await kindOf(providerCall(byType, "/chat/completions", chat, rows("reference", "person_note", "reference")));
  const none = await kindOf(providerCall(byType, "/chat/completions", chat, []));
  assert(mixed === "egress" && /no subject for the egress gate to judge/.test(none) && requests() === r0,
         `providerCall with several subjects: one refused of three refuses the call, an empty list is refused, neither dialled (${mixed}; ${none.slice(0, 60)}; ${requests() - r0})`);
  assert(await kindOf(providerCall(byType, "/chat/completions", chat, rows("reference", "reference"))) === "ok" && requests() === r0 + 1,
         "…and every one allowed is one request");
  // providerCallPrepared (SMD-3318 PR 2b, review pass 5): `prepare` runs once the hook lets the call run, so rows read
  // there are read after any wait for a slot; its subjects are gated then; null dials nothing; none at all is refused.
  const order: string[] = [];
  const priorHook = setModelCallHook(async (_call, run) => { order.push("hook"); return run(); });
  const r1 = requests();
  let prepared: unknown, nulled: unknown, refusedPrepared = "", emptyPrepared = "";
  try {
    prepared = await providerCallPrepared(byType, "/chat/completions", META_MODEL, "lint", async () => { order.push("prepare"); return { body: chat, subjects: rows("reference") }; });
    nulled = await providerCallPrepared(byType, "/chat/completions", META_MODEL, "lint", async () => null);
    refusedPrepared = await kindOf(providerCallPrepared(byType, "/chat/completions", META_MODEL, "lint", async () => ({ body: chat, subjects: rows("reference", "person_note") })));
    emptyPrepared = await kindOf(providerCallPrepared(byType, "/chat/completions", META_MODEL, "lint", async () => ({ body: chat, subjects: [] })));
  } finally {
    setModelCallHook(priorHook);
  }
  assert(order.join(",") === "hook,prepare,hook,hook,hook" && prepared !== null && nulled === null && refusedPrepared === "egress" && /no subject for the egress gate to judge/.test(emptyPrepared) && requests() === r1 + 1,
         `providerCallPrepared: prepare runs inside the hook, its rows gated then; null dials nothing, one refused subject or none refuses (${order.join(",")}; ${refusedPrepared}; ${emptyPrepared.slice(0, 50)}; ${requests() - r1} request(s))`);

  // Declared local: every dialler dials.
  const declared = resolveEmbedConfig({ OB1_LLM_BASE_URL: STUB, OB1_LLM_LOCAL: "1", OB1_EMBEDDING_MODEL: EMB_MODEL, OB1_EMBEDDING_DIM: String(DIM), OB1_METADATA_MODEL: META_MODEL });
  const n = requests();
  await createEmbedder(() => declared).embedCapture("short", subject);
  await judgePair({ content: "older", createdAt: null }, { content: "newer", createdAt: null }, declared);
  await extractEntities("Ada met Grace", declared, undefined, { kind: "extraction" });
  assert(requests() === n + 3, `declared local: three calls, three requests (${requests() - n})`);
  // Allowed by a term: likewise, and the marker unit reads the text the dialler is about to send.
  const marked = resolveEmbedConfig({ OB1_LLM_BASE_URL: STUB, OB1_EMBEDDING_MODEL: EMB_MODEL, OB1_EMBEDDING_DIM: String(DIM), OB1_METADATA_MODEL: META_MODEL, OB1_EGRESS_ALLOW: "marker:#public" });
  const m = requests();
  await extractEntities("Ada met Grace #public", marked, undefined, { kind: "extraction" });
  assert(requests() === m + 1, "extractEntities reads the marker off the text it is sending");
  assert(await kindOf(extractEntities("Ada met Grace", marked, undefined, { kind: "extraction" })) === "egress" && requests() === m + 1, "…and refuses the same text without it");
}

// ── The server, under the default, with the stub NOT declared local ─────────
const GATED_KEY = "g".repeat(64);
const OPEN_KEY = "o".repeat(64);
// The frozen policy (deny mode) names three allow terms, each for a reason:
// actor:open lets the open key's capture leave; type:idea — a type only a row
// already tagged can carry — reaches an EDIT of such a row and never a first
// capture (the type is extracted, not the caller's); and source:claude-code
// lets [7] prove capture_thought drops its caller's `source` claim: a gated
// capture NAMING source:claude-code must still be refused, since the handler
// omits the claim and the term matches nothing. The policy is set HERE, at
// module load: env() snapshots process.env once at the first request (initEnv's
// `if (ENV) return`), so a write after that first request is dead.
const { server, client: clientOf } = await bootBrain(assert, {
  url: URL_, dim: DIM, model: EMB_MODEL, provider: STUB,
  env: {
    OB1_METADATA_MODEL: META_MODEL,
    MCP_ACCESS_KEYS: `gated:write:${hashKey(GATED_KEY)},open:write:${hashKey(OPEN_KEY)}`,
    OB1_EGRESS_ALLOW: "actor:open,type:idea,source:claude-code",
    ...Object.fromEntries(["OB1_LLM_LOCAL", "OB1_CHAT_LOCAL", "OB1_EGRESS_POLICY", "OB1_EGRESS_DENY", "OB1_LLM_API_KEY", "OB1_CHAT_BASE_URL", "OB1_CHAT_API_KEY", "MCP_ACCESS_KEY", "OB1_EMBEDDING_DIMENSIONS", "OB1_CHUNK_CONTEXT"].map((k) => [k, undefined])),
  },
});
const client = clientOf("");
const call = (key: string, name: string, args: Record<string, unknown> = {}) => client.result(name, args, { key });
const sql = new SQL({ url: URL_, max: 1 });

console.log("\n[6] The server under deny: a refused capture lands without a vector and says why, at zero requests; the allowed key's reaches the stub");
{
  const before = seen.length;
  const cap = await call(GATED_KEY, "capture_thought", { content: "gated-thought-marker: a note that must not leave" });
  assert(!cap.isError && /Captured as thought — id [0-9a-f-]{36}/.test(cap.text), `the capture succeeds, typed as nothing (${cap.text.split("\n")[0]})`);
  assert(/Note: saved WITHOUT a vector — OB1_EGRESS_POLICY=deny \(the default\) and no OB1_EGRESS_ALLOW term matches this capture \(actor:open, type:idea, source:claude-code\) — the text was not sent to 127\.0\.0\.1:\d+\./.test(cap.text),
         "…the reply says the vector is missing, names the rule, the terms and the host");
  assert(/findable by exact text \(search_thoughts_keyword\)/.test(cap.text) && /once the egress policy allows the call \(a changed policy takes effect when the server restarts\): the server then embeds it by itself/.test(cap.text), "…how it is reachable meanwhile, and how it gets its vector");
  assert(/Note: no topics, people or type were extracted — OB1_EGRESS_POLICY=deny/.test(cap.text), "…and that no tags were extracted, under the same rule");
  assert(/^Captured as thought — id [0-9a-f-]{36}$/.test(cap.text.split("\n")[0]), "the first line carries no type and no topics — nothing was extracted, and nothing is dressed up as if it were");
  assert(seen.length === before, `zero requests reached the stub (${seen.length - before})`);
  const id = /id ([0-9a-f-]{36})/.exec(cap.text)![1];

  const [row] = await sql`SELECT content, metadata, embedding IS NULL AS no_vector, embedding_model FROM thoughts WHERE id = ${id}::uuid`;
  assert(row.no_vector === true && row.embedding_model === null, "the row has no vector and no model label");
  assert(row.metadata.metadata_extraction_failed === "egress_denied" && row.metadata.type === undefined && row.metadata.topics === undefined && row.metadata.source === "mcp",
         `the metadata records the refusal under the key the other failures use, with no fabricated type or topics (${JSON.stringify(row.metadata)})`);
  const [audit] = await sql`SELECT actor_name, actor_context FROM thought_audit WHERE thought_id = ${id}::uuid AND action = 'capture'`;
  const rec = audit.actor_context?.egress;
  assert(audit.actor_name === "gated" && rec && rec.policy === "deny" && rec.embeddings.allowed === false && rec.embeddings.rule === "no-allow-term" && rec.embeddings.to === HOST && rec.chat.allowed === false && rec.chat.rule === "no-allow-term",
         `the audit row carries the decision: which rule, which host, both calls (${JSON.stringify(audit.actor_context)})`);

  // A search is refused by name, at zero requests; the keyword tool finds the row without one.
  const search = await call(GATED_KEY, "search_thoughts", { query: "a note that must not leave" });
  assert(search.isError && /^Refused: the query text would be sent for its embedding, and OB1_EGRESS_POLICY=deny/.test(search.text) && /search_thoughts_keyword/.test(search.text) && /OB1_LLM_LOCAL=1/.test(search.text) && /OB1_EGRESS_ALLOW=actor:gated/.test(search.text),
         `search_thoughts is refused, with the keyword tool and both operator remedies named (${search.text.slice(0, 100)})`);
  const compat = await call(GATED_KEY, "search", { query: "a note" });
  assert(compat.isError && /^Refused: the query text/.test(compat.text), "…and so is the ChatGPT-shaped search tool");
  // The refusal is typed beside the words (SMD-2283): the code, final, and the
  // rule's token — what a program reads instead of the sentence, which rides
  // the value as `text` with the reason and the key (review pass 5).
  assert(search.sc?.code === "REFUSED_EGRESS" && search.sc?.retryable === false && search.sc?.rule === "no-allow-term" && search.sc?.text === search.text && compat.sc?.code === "REFUSED_EGRESS",
         `both refusals carry REFUSED_EGRESS, final, with the rule and the words (${JSON.stringify(search.sc)})`);
  const kw = await call(GATED_KEY, "search_thoughts_keyword", { query: "gated-thought-marker" });
  assert(!kw.isError && kw.text.includes(id), "search_thoughts_keyword finds the vectorless row by its text");
  assert(seen.length === before, `still zero requests (${seen.length - before})`);

  // An edit with new text stores it vectorless and says so; the old (absent) vector is not kept for the new text.
  const edit = await call(GATED_KEY, "update_thought", { id, content: "gated-thought-marker: the note, edited, still must not leave" });
  assert(!edit.isError && /content saved without a vector/.test(edit.text) && /Note: saved WITHOUT a vector — OB1_EGRESS_POLICY=deny/.test(edit.text), `the edit lands and says the vector is missing (${edit.text.split("\n")[0]})`);
  const [edited] = await sql`SELECT content, embedding IS NULL AS no_vector FROM thoughts WHERE id = ${id}::uuid`;
  assert(/edited/.test(edited.content) && edited.no_vector === true, "…the new text is in the row, with no vector");
  const [editAudit] = await sql`SELECT actor_context FROM thought_audit WHERE thought_id = ${id}::uuid AND action = 'update' ORDER BY created_at DESC LIMIT 1`;
  assert(editAudit.actor_context?.egress?.embeddings?.allowed === false, "…and its audit row carries the refusal too");
  const patch = await call(GATED_KEY, "update_thought", { id, metadata_patch: { pinned: true } });
  assert(!patch.isError && /metadata merged/.test(patch.text) && !/WITHOUT a vector/.test(patch.text), "a metadata-only edit sends nothing and is not judged");
  assert(seen.length === before, `zero requests through all of it (${seen.length - before})`);

  // The key an allow term names: the capture reaches the stub and lands with its vector, the decision recorded as allowed.
  const open = await call(OPEN_KEY, "capture_thought", { content: "open-thought-marker: a note that may leave" });
  assert(!open.isError && /Captured as idea/.test(open.text) && !/WITHOUT a vector/.test(open.text), `the allowed key's capture is tagged and vectored (${open.text.split("\n")[0]})`);
  assert(seen.length === before + 2 && seen.slice(-2).some((s) => s.path.endsWith("/embeddings")) && seen.slice(-2).some((s) => s.path.endsWith("/chat/completions")), `…two requests, one per call (${seen.length - before})`);
  const openId = /id ([0-9a-f-]{36})/.exec(open.text)![1];
  const [openRow] = await sql`SELECT embedding IS NOT NULL AS has, embedding_model FROM thoughts WHERE id = ${openId}::uuid`;
  assert(openRow.has === true && openRow.embedding_model === EMB_MODEL, "…with the vector and its label on the row");
  const [openAudit] = await sql`SELECT actor_context FROM thought_audit WHERE thought_id = ${openId}::uuid AND action = 'capture'`;
  const openRec = openAudit.actor_context?.egress;
  assert(openRec?.embeddings?.allowed === true && openRec.embeddings.rule === "allow-term" && openRec.chat?.allowed === true && openRec.embeddings.to === HOST,
         `the audit row records that the text LEFT, and by which rule (${JSON.stringify(openRec)})`);
  // The stub's vectors are a function of length, not meaning, so what the
  // search returns is not the point; that it embedded the query is.
  const openSearch = await call(OPEN_KEY, "search_thoughts", { query: "a note that may leave", threshold: 0 });
  assert(!openSearch.isError && !/^Refused/.test(openSearch.text) && seen.length === before + 3 && seen[seen.length - 1].path.endsWith("/embeddings"),
         `…and the allowed key searches: one embeddings request, no refusal (${seen.length - before})`);

  // A RE-CAPTURE of that tagged, vectored text under the refused key: the row
  // keeps its tags and its vector (upsert_thought merges and coalesces), the
  // reply says so rather than "no vector", nothing is sent (first review
  // pass: a placeholder topic in the refusal shape had replaced the real tags).
  const n = seen.length;
  const recap = await call(GATED_KEY, "capture_thought", { content: "open-thought-marker: a note that may leave" });
  assert(!recap.isError && /id ([0-9a-f-]{36})/.exec(recap.text)![1] === openId && seen.length === n, `the re-capture lands on the same id at zero requests (${seen.length - n})`);
  assert(/Note: the embedding call for this capture was not made — OB1_EGRESS_POLICY=deny/.test(recap.text) && /keeps the vector it had/.test(recap.text) && !/WITHOUT a vector/.test(recap.text),
         "…the reply says the existing vector stands, not that there is none");
  assert(/Note: the tagging call for this capture was not made/.test(recap.text) && /keeps its tags/.test(recap.text), "…and that the existing tags stand");
  const [kept] = await sql`SELECT metadata, embedding IS NOT NULL AS has FROM thoughts WHERE id = ${openId}::uuid`;
  assert(kept.has === true && kept.metadata.type === "idea" && Array.isArray(kept.metadata.topics) && kept.metadata.topics[0] === "stubbed" && kept.metadata.metadata_extraction_failed === "egress_denied",
         `the row keeps its vector, type and topics; only the refusal marker was merged in (${JSON.stringify(kept.metadata)})`);

  // An EDIT is judged on the row's own metadata, not the capture's bare
  // source: the type:idea term lets the refused key edit the tagged row (one
  // request), while its own untyped row stays refused (first review pass).
  const m = seen.length;
  const typedEdit = await call(GATED_KEY, "update_thought", { id: openId, content: "open-thought-marker: a note that may leave, edited by the gated key" });
  assert(!typedEdit.isError && /content re-embedded/.test(typedEdit.text) && seen.length === m + 1 && seen[m].path.endsWith("/embeddings"),
         `an edit of a row a type: term names is allowed on the row's metadata — one embeddings request (${seen.length - m})`);
  const untypedEdit = await call(GATED_KEY, "update_thought", { id, content: "gated-thought-marker: edited again, still must not leave" });
  assert(!untypedEdit.isError && /content saved without a vector/.test(untypedEdit.text) && seen.length === m + 1, "…while an edit of the untyped row is still refused at zero requests");
}

console.log("\n[7] capture_thought keeps its caller-CLAIMED source OFF the egress subject: the frozen policy's source:claude-code term does not admit a capture that names that source (SMD-1941)");
{
  // The frozen allow list carries source:claude-code (set at module load above,
  // before env() snapshotted it). A gated capture that NAMES source:claude-code
  // must STILL be refused at zero requests: the handler drops the caller's claim,
  // so the subject carries no source and the term matches nothing — actor:open
  // and type:idea do not match it either. This is the end-to-end pin of the
  // pass-1 boundary: re-adding `metadata: { source: origin }` to the capture
  // subject would let source:claude-code match and the capture would leave,
  // failing the zero-requests assertion. The row still RECORDS the label
  // (SMD-1297's per-source weight reads it); it just does not open the gate.
  const n0 = seen.length;
  const claimed = await call(GATED_KEY, "capture_thought", { content: "claims-claude-code: a gated note naming its own source", source: "claude-code" });
  assert(!claimed.isError && /Captured as thought/.test(claimed.text) && /saved WITHOUT a vector/.test(claimed.text) && seen.length === n0,
         `a gated capture naming source:claude-code, with source:claude-code in the allow list, is still refused at zero requests — the claim does not gate (${seen.length - n0})`);
  const cid = /id ([0-9a-f-]{36})/.exec(claimed.text)![1];
  const [crow] = await sql`SELECT metadata, embedding IS NULL AS no_vector FROM thoughts WHERE id = ${cid}::uuid`;
  assert(crow.no_vector === true && crow.metadata.source === "claude-code",
         `…and the row RECORDS source:claude-code all the same — the label is stored, it just does not open the gate (${JSON.stringify(crow.metadata)})`);
}

console.log("\n[8] capture_thought stamps the classifier's genre on the row (SMD-2323): an arxiv_id pre-signals research-paper, stamped even under deny; source:linear, the board's label, is refused to every key (SMD-3600)");
{
  // The genre facet is derived at capture and folded into the stored metadata.
  // Its pre-signal reads the metadata, not the wire, so it runs under deny; an
  // arxiv_id is a research-paper by rule (the tier, unset here, is never
  // reached). source:linear's project-issue is the board importers' alone
  // since SMD-3600, which write through the store, not this door.
  // A mutant that drops the payload fold (genre undefined) or
  // hardcodes it (the tier-unset fallback is `other`, not research-paper) fails
  // here — the CLASSIFIER's value, not a constant, must reach the row.
  const lin = await call(GATED_KEY, "capture_thought", { content: "claims-paper: a gated note naming an arxiv id", metadata: { arxiv_id: "2401.00001" } });
  assert(!lin.isError && /Captured as thought/.test(lin.text), `the capture succeeds (${lin.text.split("\n")[0]})`);
  const lid = /id ([0-9a-f-]{36})/.exec(lin.text)![1];
  const [lrow] = await sql`SELECT metadata FROM thoughts WHERE id = ${lid}::uuid`;
  assert(lrow.metadata.arxiv_id === "2401.00001" && lrow.metadata.genre === "research-paper",
         `the row carries the classifier's genre from the arxiv_id pre-signal, not undefined and not the other fallback (${JSON.stringify(lrow.metadata)})`);
  const board = await call(GATED_KEY, "capture_thought", { content: "claims-linear: a gated note naming source linear", source: "linear" });
  assert(board.isError && /^Refused: `source: "linear"` is the board's own label/.test(board.text), `source:linear is refused through the door (${board.text.split("\n")[0]})`);
}

console.log("\n[9] The provider away, a capture the gate allows is saved without its vector all the same; the audit row says both what the gate decided and why no vector came; the provider back, the same text takes its vector (SMD-2888)");
{
  // The stub stopped: its port refuses the connection, as a stopped Ollama's
  // does — the runtime's own error, not a status, for both calls.
  const port = stub.port;
  stub.stop(true);
  const content = "away-thought-marker: a note captured while the provider is away";
  const cap = await call(OPEN_KEY, "capture_thought", { content });
  const id = /id ([0-9a-f-]{36})/.exec(cap.text)?.[1];
  assert(!cap.isError && !!id && new RegExp(`Note: saved WITHOUT a vector — the embedding provider at http://127\\.0\\.0\\.1:${port}/v1 was unavailable \\(the connection was refused\\)\\.`).test(cap.text),
    `the capture succeeds and says the provider was unavailable, where and why (${cap.text.replace(/\n+/g, " / ").slice(0, 220)})`);
  assert(new RegExp(`Note: no topics, people or type were extracted — the chat provider at http://127\\.0\\.0\\.1:${port}/v1 was unavailable \\(provider_unreachable\\)\\.`).test(cap.text) && !/OB1_EGRESS_POLICY/.test(cap.text),
    "…no tags were made, for the same reason, and no note blames the gate, which allowed both calls");
  const [row] = await sql`SELECT embedding IS NULL AS no_vector, embedding_model, metadata FROM thoughts WHERE id = ${id!}::uuid`;
  assert(row.no_vector === true && row.embedding_model === null && row.metadata.metadata_extraction_failed === "provider_unreachable" && row.metadata.topics === undefined && row.metadata.type === undefined,
    `the row: no vector, no model label, the marker alone — no placeholder tags (${JSON.stringify(row.metadata)})`);
  const [audit] = await sql`SELECT actor_context FROM thought_audit WHERE thought_id = ${id!}::uuid AND action = 'capture'`;
  const ctx = audit.actor_context;
  assert(ctx?.vector_failed === "provider_unreachable" && ctx?.egress?.embeddings?.allowed === true && ctx.egress.embeddings.rule === "allow-term",
    `the audit row: the gate allowed the call, and vector_failed says why no vector came of it (${JSON.stringify(ctx)})`);

  // The stub back on its port: the same text sent again takes the vector on the same id.
  stub = Bun.serve({ port, ...stubOpts, hostname: "127.0.0.1" });
  const again = await call(OPEN_KEY, "capture_thought", { content });
  const [after] = await sql`SELECT embedding IS NOT NULL AS has, embedding_model FROM thoughts WHERE id = ${id!}::uuid`;
  assert(!again.isError && again.text.includes(id!) && !/WITHOUT a vector|was unavailable/.test(again.text) && after.has === true && after.embedding_model === EMB_MODEL,
    `the provider back, the same text sent again lands on the same id with its vector and label (${JSON.stringify(after)})`);
}

// The MCP server's entry as the stack runs it (SMD-2287): its own process, in front of a REST core at `restPort`,
// holding the forward key that core's MCP_ACCESS_KEYS lists (FORWARD_ENTRY).
const FORWARD_KEY = "f0".repeat(32);
const FORWARD_ENTRY = `mcp-forwarder:forward:${hashKey(FORWARD_KEY)}`;
const mcpEntry = (restPort: number) => atCut.child(Bun.spawn(["bun", "--no-env-file", "index.ts"], {
  cwd: `${import.meta.dir}/../mcp-server`,
  env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", PORT: "0", OB1_LISTEN_HOST: "127.0.0.1", OB1_REST_URL: `http://127.0.0.1:${restPort}`, OB1_FORWARDER_KEY: FORWARD_KEY, OB1_PLUGINS: "" },
  stdout: "pipe",
  stderr: "pipe",
}));
// A tool call through the entry: its reply's text and whether it is a tool error. mcpClient's rpc throws where the
// entry is dead or answers no MCP message; here that is a tool error saying what came back, so the row that called
// fails and the suite runs on (SMD-3301).
const toolCaller = (atMcp: McpClient) => async (name: string, args: Record<string, unknown>) => {
  try {
    const { text, isError } = replyOf(await atMcp.rpc("tools/call", { name, arguments: args }));
    return { text, isError };
  } catch (e) {
    return { text: `(no answer: ${(e as Error).message})`, isError: true };
  }
};

console.log("\n[10] The ticket's Verify, through the servers' own processes (SMD-2889): a capture saved while the provider is down gets its vector once the provider answers, with no hand step — embedded once, though two REST cores each run a mender; semantic search finds it, and keyed /health counts none waiting");
{
  // A port nothing answers on yet: the provider down. Each REST core is its
  // own process, as the container runs it, so its mender is the one boot
  // starts (api.ts under import.meta.main), here every second. Two of them,
  // taking turns under the leader lock, and the MCP server's entry in front
  // of the first for the tool calls (SMD-2287 PR 6a: index.ts was the second
  // mender, and served the calls itself).
  // The provider's port refuses until the stub binds it: a quiet port, below the kernels' default ranges for port 0, so
  // none of the two REST cores and the MCP server's entry, each at PORT 0, can be handed it (SMD-3296).
  const providerPort = quietPort();
  const childEnv = () => ({
    // The suite's background slots, off in CI and ci-parity.sh (SMD-3379 PR 2b-2b), as its PATH.
    ...(process.env.OB1_BACKGROUND_SLOTS !== undefined ? { OB1_BACKGROUND_SLOTS: process.env.OB1_BACKGROUND_SLOTS } : {}),
    PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", PORT: "0", OB1_LISTEN_HOST: "127.0.0.1", OB1_STORE: "sql", DATABASE_URL: URL_,
    OB1_LLM_BASE_URL: `http://127.0.0.1:${providerPort}/v1`, OB1_LLM_LOCAL: "1", OB1_EMBEDDING_MODEL: EMB_MODEL, OB1_EMBEDDING_DIM: String(DIM), OB1_METADATA_MODEL: META_MODEL,
    MCP_ACCESS_KEYS: `open:write:${hashKey(OPEN_KEY)},${FORWARD_ENTRY}`, OB1_VECTOR_MEND_INTERVAL: "1",
    // A pool of one: the leader lock holds a connection of its own, so the tick's reads and writes
    // and every request still have the pool's (review pass 2: the lock took the only one and the server hung).
    OB1_PG_POOL: "1",
  });
  // The second REST core: a mender of its own, the two taking turns under the leader lock.
  const child = atCut.child(Bun.spawn(["bun", "--no-env-file", "api.ts"], { cwd: import.meta.dir, env: childEnv(), stdout: "pipe", stderr: "pipe" }));
  // The first, with the key to its coordinator's slot relay (SMD-3379 PR 3b-2): a stand-in coordinator that answers each
  // ask `own` and records what the api's own process sends — api.ts asks for the socket (`relaySocket`), no other process.
  const relayKey = "relay-key-of-this-brain-0123";
  const relayed: { key: string | null; frames: { slot?: string; cls?: string }[] } = { key: null, frames: [] };
  const relayStub = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch: (req, srv) => { relayed.key = req.headers.get("x-brain-key"); return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
    websocket: { message(ws, m) { const f = JSON.parse(String(m)); relayed.frames.push(f); if (f.slot === "ask" && f.cls === "background") ws.send(JSON.stringify({ slot: "own", id: f.id })); } },
  });
  const api = atCut.child(Bun.spawn(["bun", "--no-env-file", "api.ts"], { cwd: import.meta.dir, env: { ...childEnv(), OB1_SLOT_RELAY_KEY: relayKey, OB1_SLOT_RELAY_URL: `ws://127.0.0.1:${relayStub.port}/v1/relay` }, stdout: "pipe", stderr: "pipe" }));
  const [childServed, apiServed] = await Promise.all([childPort(child, 20_000), childPort(api, 20_000)]);
  const serverPort = childServed.port, apiPort = apiServed.port;
  const mcp = mcpEntry(apiPort);
  const mcpPort = (await childPort(mcp, 20_000)).port;
  const at = `http://127.0.0.1:${mcpPort}`;
  const rpc = toolCaller(mcpClient(`${at}/mcp`, OPEN_KEY));
  let provider: ReturnType<typeof Bun.serve> | undefined;
  let mended = false;
  try {
    let up = false;
    for (let deadline = Date.now() + 15_000; !up && Date.now() < deadline; ) {
      up = (await Promise.all([at, `http://127.0.0.1:${serverPort}`, `http://127.0.0.1:${apiPort}`].map((u) => fetch(`${u}/health`, { signal: AbortSignal.timeout(2_000) }).then((r) => r.ok, () => false)))).every(Boolean);
      if (!up) await Bun.sleep(100);
    }
    assert(up, "the MCP server's and both REST cores' own processes answer /health");
    const content = "mend-verify-marker: a note captured while the provider is down, mended without a hand step";
    const cap = await rpc("capture_thought", { content });
    const id = /id ([0-9a-f-]{36})/.exec(cap.text)?.[1];
    assert(!cap.isError && !!id && /saved WITHOUT a vector/.test(cap.text) && /the server embeds it by itself once the provider answers/.test(cap.text),
      `the provider down: saved without a vector, and the reply says the server will embed it (${cap.text.replace(/\n+/g, " / ").slice(0, 200)})`);
    // Undefined where the entry is dead or answers no record, which fails the row that reads it (SMD-3301).
    const health = async () => {
      try {
        return ((await (await fetch(`${at}/health`, { headers: { "x-brain-key": OPEN_KEY } })).json()) as { database?: { vectorless?: number } }).database?.vectorless;
      } catch {
        return undefined;
      }
    };
    // [6]'s refused rows wait too: this server declares its provider local, so the gate refuses none of them.
    const waiting = (await sql`SELECT count(*)::int AS n FROM thoughts WHERE embedding IS NULL`)[0].n;
    assert(waiting >= 1 && (await health()) === waiting, `keyed /health counts the rows that wait, this one among them (${waiting})`);
    // Several of the menders' ticks with the provider still down: nothing changes, and the outage is said once.
    await Bun.sleep(11_000);
    // The row read only where the capture gave its id: a failed capture leaves none to read, and the rows that read it
    // fail rather than throw (SMD-3301).
    const [still] = id === undefined ? [] : await sql`SELECT embedding IS NULL AS bare FROM thoughts WHERE id = ${id}::uuid`;
    assert(still?.bare === true, `the provider still down after the first ticks: the row waits (${id === undefined ? "no id captured" : JSON.stringify(still)})`);
    // The provider back on its port; no hand step.
    provider = Bun.serve({ port: providerPort, ...stubOpts, hostname: "127.0.0.1" });
    for (let deadline = Date.now() + 15_000; id !== undefined && !mended && Date.now() < deadline; ) {
      mended = (await sql`SELECT embedding IS NOT NULL AS has FROM thoughts WHERE id = ${id}::uuid`)[0]?.has === true;
      if (!mended) await Bun.sleep(200);
    }
    const [row] = id === undefined ? [] : await sql`SELECT embedding_model FROM thoughts WHERE id = ${id}::uuid`;
    assert(mended && row?.embedding_model === EMB_MODEL, `the provider back: within 15 s at a 1 s interval the row has its vector and label, no hand step (${JSON.stringify(row)})`);
    // Every row that waited mended (the rows behind it in id order may be a tick behind), then counted.
    for (let deadline = Date.now() + 15_000; (await health()) !== 0 && Date.now() < deadline; ) await Bun.sleep(200);
    assert((await health()) === 0, "keyed /health: none wait");
    const embeds = seen.filter((s) => s.path.endsWith("/embeddings") && s.input === content).length;
    const [events] = await sql`SELECT count(*)::int AS n, count(DISTINCT thought_id)::int AS rows FROM thought_audit WHERE actor_name = 'vector-mender'`;
    assert(embeds === 1 && events.n === events.rows && events.n === waiting, `two menders, each row embedded and written once (${embeds} embedding call(s) for this text; ${events.n} mender events over ${events.rows} rows, ${waiting} waited)`);
    const found = await rpc("search_thoughts", { query: content, limit: 5 });
    assert(!found.isError && id !== undefined && found.text.includes(id), `semantic search finds it (${found.text.replace(/\n+/g, " / ").slice(0, 160)})`);

    // One REST core's mender alone: the second stopped (as the stack runs one,
    // SMD-2287), the provider down again, a capture through REST; the provider
    // back, the REST core mends it.
    child.kill();
    await child.exited;
    provider?.stop(true);
    provider = undefined;
    const apiAt = `http://127.0.0.1:${apiPort}`;
    const restContent = "mend-verify-marker: a note captured through REST while the provider is down, mended by the REST core";
    const made = await fetch(`${apiAt}/v1/thoughts`, { method: "POST", headers: { "Content-Type": "application/json", "x-brain-key": OPEN_KEY }, body: JSON.stringify({ content: restContent }) });
    const madeBody = await made.json() as { id?: string; embeddingAttached?: boolean };
    assert(made.status === 201 && !!madeBody.id && madeBody.embeddingAttached === false, `through REST with the provider down: saved, no vector attached (${made.status} ${JSON.stringify(madeBody)})`);
    provider = Bun.serve({ port: providerPort, ...stubOpts, hostname: "127.0.0.1" });
    let restMended = false;
    for (let deadline = Date.now() + 15_000; !restMended && Date.now() < deadline; ) {
      restMended = (await sql`SELECT embedding IS NOT NULL AS has FROM thoughts WHERE id = ${madeBody.id!}::uuid`)[0].has === true;
      if (!restMended) await Bun.sleep(200);
    }
    // The REST core keeps its own state, re-probed as the MCP server's is (SMD-2890): its keyed /health says so.
    const apiProvider = (await (await fetch(`${apiAt}/health`, { headers: { "x-brain-key": OPEN_KEY } })).json() as { provider?: { status?: string; reprobeS?: number | null } }).provider;
    assert(apiProvider?.reprobeS === 15 && ["unreachable", "answering"].includes(apiProvider.status ?? ""), `the REST core re-probes its provider, at the default 15 s, and its keyed /health says so (${JSON.stringify(apiProvider)})`);
    const restFound = await (await fetch(`${apiAt}/v1/search`, { method: "POST", headers: { "Content-Type": "application/json", "x-brain-key": OPEN_KEY }, body: JSON.stringify({ query: restContent, limit: 5 }) })).text();
    assert(restMended && restFound.includes(madeBody.id!), "the second REST core gone, the first's own mender gives it its vector, and REST search finds it");
    const slots = relayed.frames.map((f) => `${f.slot}${f.cls ? `:${f.cls}` : ""}`);
    assert(relayed.key === relayKey && slots.includes("ask:background") && slots.includes("running:background") && slots.includes("done"),
      `with OB1_SLOT_RELAY_KEY, the REST core's own process asks its coordinator's relay for its model calls, with the key: a background ask, its own share reported running, and done (${[...new Set(slots)].join(", ")})`);
  } catch (e) {
    // Anything else a dead child or a wrong answer throws (the REST core's own reads, say) ends the section at a failed
    // row, not the suite: the rows of its stop below and the sections after it still run (SMD-3301).
    assert(false, `[10] stopped, the rest of its rows unrun: ${(e as Error).message}`);
  } finally {
    child.kill();
    api.kill();
    mcp.kill();
    const hung = setTimeout(() => { child.kill("SIGKILL"); api.kill("SIGKILL"); mcp.kill("SIGKILL"); }, 10_000);
    const codes = await Promise.all([child.exited, api.exited, mcp.exited]);
    clearTimeout(hung);
    provider?.stop(true);
    void relayStub.stop(true);
    assert(relayed.frames.some((f) => f.slot === "bye"), "and says bye to it as it stops, so the coordinator keeps none of its calls (SMD-3379 PR 3b-2, review pass 2)");
    const said = (await childServed.stdout.rest()) + (await new Response(child.stderr).text()) + (await apiServed.stdout.rest()) + (await new Response(api.stderr).text());
    const menderLines = said.split("\n").filter((l) => /vector mender/.test(l));
    // Down for 11 s at a 1 s interval, about six ticks, and two menders: the outage said once by each at most, not per tick.
    const downLines = menderLines.filter((l) => /the embedding provider is unavailable/.test(l)).length;
    assert(downLines >= 1 && downLines <= 2 && menderLines.some((l) => /\d+ thoughts? given a vector/.test(l)), `the servers said the outage once each at most, and the mend (${menderLines.join(" / ")})`);
    assert(codes.every((c) => c === 0) && !/the tick failed/.test(said), `both stop cleanly, no tick failing on the closing pool (exit ${codes.join(", ")})`);
    if (!mended) console.log(said.split("\n").slice(-15).map((l) => `      ${l}`).join("\n"));
  }
}

console.log("\n[11] The ticket's Verify, through the server's own process (SMD-2890): started with its provider down, it serves degraded — a capture lands, a search answers by exact matches, keyed /health says unreachable since when while keyless /health stays `ok` — and leaves degraded by its re-probe alone within the interval once the provider answers, the same process throughout");
{
  // The provider's port refuses until the stub binds it: a quiet port, below the kernels' ranges for port 0. The REST
  // core and the MCP server's entry bind PORT 0 and say theirs, and neither can be handed it (SMD-3296).
  const providerPort = quietPort();
  // The REST core, which holds the provider's state, and the MCP server's entry in front of it, as the stack runs
  // them (SMD-2287 PR 6a: index.ts did both). The mender off, so the only thing that can see the provider back is
  // the re-probe.
  const child = atCut.child(Bun.spawn(["bun", "--no-env-file", "api.ts"], {
    cwd: import.meta.dir,
    env: {
      ...(process.env.OB1_BACKGROUND_SLOTS !== undefined ? { OB1_BACKGROUND_SLOTS: process.env.OB1_BACKGROUND_SLOTS } : {}),
      PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", PORT: "0", OB1_LISTEN_HOST: "127.0.0.1", OB1_STORE: "sql", DATABASE_URL: URL_,
      OB1_LLM_BASE_URL: `http://127.0.0.1:${providerPort}/v1`, OB1_LLM_LOCAL: "1", OB1_EMBEDDING_MODEL: EMB_MODEL, OB1_EMBEDDING_DIM: String(DIM), OB1_METADATA_MODEL: META_MODEL,
      MCP_ACCESS_KEYS: `open:write:${hashKey(OPEN_KEY)},${FORWARD_ENTRY}`, OB1_VECTOR_MEND_INTERVAL: "off", OB1_PROVIDER_REPROBE_INTERVAL: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  }));
  const childServed = await childPort(child, 20_000);
  const serverPort = childServed.port;
  const mcp = mcpEntry(serverPort);
  const mcpPort = (await childPort(mcp, 20_000)).port;
  const at = `http://127.0.0.1:${mcpPort}`;
  const rpc = toolCaller(mcpClient(`${at}/mcp`, OPEN_KEY));
  type Provider = { status: string; since?: string; reason?: string; clears?: string; by?: string; reprobeS?: number | null; reprobeByCall?: boolean };
  // A keyed /health that misses its deadline answers plain `ok`: no record, said as such rather than thrown (review pass 1).
  // A dead entry answers nothing, said as such too (SMD-3301).
  const keyed = async (): Promise<Provider | undefined> => {
    let t: string;
    try { t = await (await fetch(`${at}/health`, { headers: { "x-brain-key": OPEN_KEY } })).text(); } catch (e) { return { status: `no answer: ${(e as Error).message}` }; }
    try { return (JSON.parse(t) as { provider?: Provider }).provider; } catch { return { status: `not a record: ${t.slice(0, 40)}` }; }
  };
  let provider: ReturnType<typeof Bun.serve> | undefined;
  let models = 0;
  let cleared = false;
  // Review pass 3: /embeddings answering 503 behind a /models that answers, and the call-shaped probes counted.
  let embeds503 = false;
  let probeCalls = 0;
  try {
    let up = false;
    for (let deadline = Date.now() + 15_000; !up && Date.now() < deadline; ) {
      up = (await Promise.all([at, `http://127.0.0.1:${serverPort}`].map((u) => fetch(`${u}/health`, { signal: AbortSignal.timeout(2_000) }).then((r) => r.ok, () => false)))).every(Boolean);
      if (!up) await Bun.sleep(100);
    }
    assert(up, "the REST core's and the MCP server's own processes start with the provider down");
    let p = await keyed();
    for (let deadline = Date.now() + 5_000; p?.status !== "unreachable" && Date.now() < deadline; ) { await Bun.sleep(100); p = await keyed(); }
    assert(p?.status === "unreachable" && /^\d{4}-\d\d-\d\dT/.test(p.since ?? "") && p.reason === "provider_unreachable" && p.reprobeS === 1,
      `keyed /health: the provider unreachable since its first probe, re-probed every second (${JSON.stringify(p)})`);
    // Both processes' keyless /health: the MCP server's answers `ok` without asking anyone, so the one that can say
    // otherwise is the REST core's, which holds the degraded state and is what compose's healthcheck asks (review pass 1).
    const keyless = await fetch(`${at}/health`);
    const keylessCore = await fetch(`http://127.0.0.1:${serverPort}/health`);
    assert(keyless.status === 200 && (await keyless.text()) === "ok" && keylessCore.status === 200 && (await keylessCore.text()) === JSON.stringify({ status: "ok" }),
      "keyless /health stays liveness, the REST core's and the MCP server's, so nothing restarts a degraded brain");
    const content = "degraded-verify-marker DGV-2890: a note captured while the provider is not up yet";
    const cap = await rpc("capture_thought", { content });
    const id = /id ([0-9a-f-]{36})/.exec(cap.text)?.[1];
    assert(!cap.isError && !!id && /saved WITHOUT a vector/.test(cap.text), `a capture lands, without its vector (${cap.text.replace(/\n+/g, " / ").slice(0, 160)})`);
    const kw = await rpc("search_thoughts_keyword", { query: "DGV-2890" });
    assert(!kw.isError && id !== undefined && kw.text.includes(id), `keyword search finds it (${kw.text.slice(0, 120)})`);
    const sem = await rpc("search_thoughts", { query: "DGV-2890", limit: 5 });
    assert(!sem.isError && id !== undefined && sem.text.includes(id), `search_thoughts answers by its exact match (${sem.text.replace(/\n+/g, " / ").slice(0, 160)})`);
    const info = await rpc("brain_info", {});
    assert(/^Provider:\s+unreachable since \S+ \(the connection was refused\) — serving degraded: .*; re-probed every 1 s by GET \/models$/m.test(info.text), `brain_info's Provider row says so (${info.text.split("\n").find((l) => l.startsWith("Provider:"))})`);
    // The provider comes up on its port: no call is made (the mender off, no
    // capture, no search), so only the re-probe can see it.
    provider = Bun.serve({ port: providerPort, hostname: "127.0.0.1", fetch: async (req) => {
      if (req.method === "GET") { models++; return Response.json({ object: "list", data: [] }); }
      if (new URL(req.url).pathname.endsWith("/embeddings")) {
        const b = (await req.clone().json()) as { input?: unknown };
        if (JSON.stringify(b.input ?? "").includes("probe")) probeCalls++;
        if (embeds503) return new Response("{}", { status: 503 });
      }
      return stubOpts.fetch(req);
    } });
    const t0 = Date.now();
    for (let deadline = t0 + 5_000; !cleared && Date.now() < deadline; ) {
      cleared = (await keyed())?.status === "answering";
      if (!cleared) await Bun.sleep(100);
    }
    const took = Date.now() - t0;
    assert(cleared && models >= 1 && models <= 3 && took < 3_000, `the provider up: within the 1 s interval and a probe's time, keyed /health says answering, by a re-probe (${took} ms, ${models} probe(s))`);
    const after = models;
    await Bun.sleep(2_500);
    assert(models === after, `answering, it is not probed again (${models - after} more in 2.5 s)`);
    // An outage only a call can see — /models answers, /embeddings 503s, as a
    // proxy whose backend is down — on a quiet brain with the mender off: the
    // GET /models probe cannot end it, and nothing else calls; the loop's
    // call-shaped probe does, in this process (review pass 3).
    embeds503 = true;
    const cap2 = await rpc("capture_thought", { content: "degraded-verify-marker DGV-2890b: captured while the embeddings call answers 503" });
    const p2 = await keyed();
    assert(!cap2.isError && /saved WITHOUT a vector/.test(cap2.text) && p2?.status === "unreachable" && p2.clears === "call" && p2.reason === "provider_503" && p2.reprobeByCall === true,
      `a capture's 503: saved without its vector, the state a call's outage (${JSON.stringify(p2)})`);
    const modelsAt = models;
    const probesAt = probeCalls;
    await Bun.sleep(1_500);
    assert(probeCalls > probesAt && (await keyed())?.status === "unreachable", `still failing: probed by a call each interval, still unreachable (${probeCalls - probesAt} call-shaped probe(s))`);
    embeds503 = false;
    let back = false;
    for (let deadline = Date.now() + 5_000; !back && Date.now() < deadline; ) {
      back = (await keyed())?.status === "answering";
      if (!back) await Bun.sleep(100);
    }
    assert(back && models - modelsAt >= probeCalls - probesAt, `the embeddings call back: answering within the interval, by the call-shaped probe, each after a GET /models that answered (${models - modelsAt} GET, ${probeCalls - probesAt} call(s))`);
    assert(child.exitCode === null && !child.killed, "the same process throughout: no exit, no restart");
  } catch (e) {
    // As [10]'s: a throw ends the section at a failed row, not the suite (SMD-3301).
    assert(false, `[11] stopped, the rest of its rows unrun: ${(e as Error).message}`);
  } finally {
    child.kill();
    mcp.kill();
    const hung = setTimeout(() => { child.kill("SIGKILL"); mcp.kill("SIGKILL"); }, 10_000);
    const [code] = await Promise.all([child.exited, mcp.exited]);
    clearTimeout(hung);
    provider?.stop(true);
    const said = (await childServed.stdout.rest()) + (await new Response(child.stderr).text());
    const lines = said.split("\n").filter((l) => /^provider: /.test(l));
    assert(lines.length === 4 && /does not answer \(the connection was refused\) — serving degraded/.test(lines[0]) && /answers again — no longer degraded/.test(lines[1]) && /fails its calls \(it answered 503\)/.test(lines[2]) && /answers again/.test(lines[3]),
      `the server said each change once — degraded, back, degraded on the 503, back — though captured, searched and probed meanwhile (${lines.join(" / ")})`);
    assert(code === 0, `it stops cleanly (exit ${code})`);
    if (!cleared) console.log(said.split("\n").slice(-15).map((l) => `      ${l}`).join("\n"));
  }
}

await sql.close();
server.stop();
stub.stop();
report();
