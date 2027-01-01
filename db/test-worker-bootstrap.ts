#!/usr/bin/env bun
/**
 * test-worker-bootstrap.ts — the db/ claim workers' shared bootstrap
 * (db/worker-bootstrap.ts, SMD-2134 cut 3 / SMD-2303), hermetic.
 *
 * No Postgres, no model, no network. Covers the egress slice: the banner line,
 * the bare refusal reason, the blanket-gate sentence (verb and knob as
 * parameters, one remedy tail), and the identity re-gate wording — with the
 * drop-the-gate mutant, that a remote endpoint under the default deny is
 * refused while a local one proceeds. The worker key's refusals before a store
 * is opened, a read-scope key's among them, the registry never asked for one
 * (SMD-2667). And the outage slice (SMD-2599): which
 * database errors a follower waits out, and the wait's schedule; a statement
 * run through it, and a worker key's lookup that meets the database down — a
 * closed loopback port, the one URL dialled, refused at once (SMD-2752). And
 * db/sleep.ts's re-embed numbers and back-off on an outage that made a thought
 * a suspect (SMD-4254), pure: the module's import runs nothing. And the advice
 * under a policy that does not parse (SMD-5749): the blanket gate's, the
 * profile's, board-sync's and metadata-norm's, none suggesting an allow term.
 * And the provider retry the profile, metadata-norm and the digest share
 * (SMD-5544): a transient failure retried once per pause, then thrown; any
 * other thrown at once; each line in this code's words, never the provider's.
 */

import { providerEndpoint, ProviderError } from "../server-portable/embed.ts";
import { DecisionRefused } from "../server-portable/jev.ts";
import { partWriteError } from "../server-portable/consolidate-decide.ts";
import { resolveEgressPolicy, ROW_UNITS } from "../server-portable/egress.ts";
import { hashKey } from "../server-portable/auth.ts";
import { REEMBED_THOUGHT_BACKOFF_MAX_MS, REEMBED_THOUGHT_BACKOFF_MS, REEMBED_THOUGHT_PERIOD_MS, REEMBED_THOUGHT_PROBE_MS, REEMBED_THOUGHT_WAIT_MS, ThoughtWaitBackoff } from "./sleep.ts";
import { blanketGate, classifyError, databasePermanent, databaseUnavailable, egressDescription, egressRefusal, fault, followClassify, followedPass, isOut, lookupOutage, modelMissing, PERMANENT_REFUSALS, probeRefusal, outageWait, PROBE_PROMPT, missingModelIs, modelListed, probeAtStart, probeChat, probedFault, probeUntil, ProbeRefused, providerFailure, providerHost, ProviderDown, ProviderOutage, EXTRACT_REQUEST_FIELDS, JUDGE_REQUEST_FIELDS, sameModel, regateMessage, requestShapeRefused, SUSPECT_WINDOW_MS, throughOutage, timedOut, TRANSIENT_PAUSES_MS, Unreturned, unparsedRemedy, waitAtStart, waitForDatabase, waitOut, waitOutProvider, withProviderRetry, workerIdentity, type Probe } from "./worker-bootstrap.ts";
import { ALLOW_ADVICE, allowAdvice } from "./bio-profile.ts";
import { wholesaleAdvice } from "./sync-linear.ts";
import { nothingLeavesLine, refusalAdvice } from "./metadata-norm.ts";
import { createAssert, type BooleanAssert } from "./test-support.ts";

const { assert, report } = createAssert();
const ok: BooleanAssert = assert;

// A remote endpoint the gate has a say over, and a local one it does not.
const remote = providerEndpoint("https://api.openai.com", "k", false);
const local = providerEndpoint("http://localhost:11434", undefined, true, "OB1_LLM_LOCAL");
// The default policy: deny, no allow terms — every remote call refused.
const deny = resolveEgressPolicy({});

// ---------------------------------------------------------------------------
// egressRefusal — the bare reason, or null.
// ---------------------------------------------------------------------------
{
  const reason = egressRefusal(remote, deny, ROW_UNITS);
  ok(reason !== null && /deny \(the default\)/.test(reason) && /api\.openai\.com/.test(reason),
    "a remote endpoint under the default deny is refused, and the reason names the policy and the host");
  ok(egressRefusal(local, deny, ROW_UNITS) === null, "a local endpoint is never refused — the gate does not apply");
  // Drop-the-gate mutant: were the gate not consulted, the remote reason would
  // be null like the local one. The two must differ.
  ok(egressRefusal(remote, deny, ROW_UNITS) !== egressRefusal(local, deny, ROW_UNITS),
    "the gate distinguishes the remote endpoint from the local one (drop-the-gate mutant)");
}

// ---------------------------------------------------------------------------
// The units default — the optimistic keyed gate. With a worker key set the
// workers pass units=undefined, which credits KEYED_UNITS (an actor among
// them); the keyless caller passes ROW_UNITS, which carries no actor. Under a
// deny policy whose only allow term is an actor:, the two must differ — the
// keyed gate passes, the keyless one (and the identity re-gate) is refused.
// ---------------------------------------------------------------------------
{
  const actorAllow = resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:someone" });
  ok(egressRefusal(remote, actorAllow, undefined) === null,
    "units undefined reaches the default KEYED_UNITS (an actor among them): an actor: allow term lets the optimistic keyed gate pass");
  const keyless = egressRefusal(remote, actorAllow, ROW_UNITS);
  ok(keyless !== null && /names a unit this caller never carries/.test(keyless),
    "the same policy refuses a ROW_UNITS caller — it carries no actor for the actor: term to match (the re-gate case)");
}

// ---------------------------------------------------------------------------
// blanketGate — the worker's full "Nothing would be <verb>" sentence.
// ---------------------------------------------------------------------------
{
  const refused = blanketGate({ endpoint: remote, policy: deny, units: ROW_UNITS, verb: "extracted", localKnobKey: "OB1_CHAT_LOCAL" });
  ok(refused !== null && refused.startsWith("Nothing would be extracted: "), "the sentence opens with the pass's own verb");
  ok(refused !== null && refused.includes("Declare the endpoint local (OB1_CHAT_LOCAL=1) if it is, name what may leave in OB1_EGRESS_ALLOW, or set OB1_EGRESS_POLICY — in words, before a pass that would fail every row it claims."),
    "the remedy tail is one text, and names the knob it was given");
  // The verb is the only thing that changes between workers.
  const judged = blanketGate({ endpoint: remote, policy: deny, units: ROW_UNITS, verb: "judged", localKnobKey: "OB1_CHAT_LOCAL" });
  ok(judged !== null && judged.startsWith("Nothing would be judged: "), "another worker gets the same sentence with its own verb");
  ok(refused !== null && judged !== null && refused.slice("Nothing would be extracted".length) === judged.slice("Nothing would be judged".length),
    "only the verb differs — the reason and the remedy are identical");
  // A pass that may run gets no refusal (drop-the-gate: a local endpoint proceeds).
  ok(blanketGate({ endpoint: local, policy: deny, units: ROW_UNITS, verb: "re-embedded", localKnobKey: "OB1_LLM_LOCAL" }) === null,
    "a local endpoint returns null — the pass proceeds");
}

// ---------------------------------------------------------------------------
// A policy that does not parse (SMD-5749): the gate refuses every call to an
// endpoint not declared local whatever terms did parse (SMD-4190), so no allow
// term is a way out and none is suggested. unparsedRemedy is the one text; the
// blanket gate, the digest, the profile, board-sync, the findings and
// metadata-norm each say it, and under a policy that parses their own words,
// unchanged.
// ---------------------------------------------------------------------------
const UNPARSED: readonly { what: string; env: Record<string, string>; knob: string }[] = [
  { what: "a bad mode", env: { OB1_EGRESS_POLICY: "alow" }, knob: "OB1_EGRESS_POLICY" },
  { what: "a bad allow term", env: { OB1_EGRESS_ALLOW: "type:capture, actor" }, knob: "OB1_EGRESS_ALLOW" },
  { what: "a bad deny term", env: { OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "phi" }, knob: "OB1_EGRESS_DENY" },
];
const ALLOW_SUGGESTIONS = [/name what may leave in OB1_EGRESS_ALLOW/, /allow this writer/, /OB1_EGRESS_ALLOW=/, /allow actor:/i, /actor: term wants/, /type:digest/, /type:board-finding/];
const suggestsTerm = (s: string): boolean => ALLOW_SUGGESTIONS.some((re) => re.test(s));
{
  ok(unparsedRemedy(deny) === null && unparsedRemedy(resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:w" })) === null && unparsedRemedy(resolveEgressPolicy({ OB1_EGRESS_POLICY: "off" })) === null,
    "unparsedRemedy: null under a policy that parses, so the worker's own advice stands");
  const two = resolveEgressPolicy({ OB1_EGRESS_POLICY: "alow", OB1_EGRESS_ALLOW: "bogus,also-bogus" });
  const both = unparsedRemedy(two);
  ok(both === "correct OB1_EGRESS_POLICY and OB1_EGRESS_ALLOW, which did not parse (no term lets anything out until the egress policy does)",
    `unparsedRemedy names each knob that did not parse, once, and suggests no term (${both})`);
  ok(unparsedRemedy(two, { local: "declare the endpoint local (OB1_LLM_LOCAL=1) if it is", opens: true })?.startsWith("Correct OB1_EGRESS_POLICY") === true
    && unparsedRemedy(two, { local: "declare the endpoint local (OB1_LLM_LOCAL=1) if it is" })?.endsWith(", or declare the endpoint local (OB1_LLM_LOCAL=1) if it is") === true,
    "unparsedRemedy: `opens` begins a sentence, and the caller's local clause stays a way out");
  ok(unparsedRemedy({ problems: ["something else"] }) === "correct the egress settings the reason names, which did not parse (no term lets anything out until the egress policy does)",
    "unparsedRemedy: a problem naming no knob is the egress settings the reason names");

  for (const { what, env, knob } of UNPARSED) {
    const policy = resolveEgressPolicy(env);
    ok(policy.problems.length === 1, `${what}: the policy has the one problem (${JSON.stringify(policy.problems)})`);
    const s = blanketGate({ endpoint: remote, policy, units: ROW_UNITS, verb: "extracted", localKnobKey: "OB1_CHAT_LOCAL" }) ?? "";
    ok(s.startsWith("Nothing would be extracted: the egress policy did not parse") && s.includes(policy.problems[0]),
      `${what}: blanketGate's sentence names the problem (${s})`);
    ok(!s.includes("name what may leave in OB1_EGRESS_ALLOW") && !suggestsTerm(s),
      `${what}: blanketGate's sentence has no "name what may leave in OB1_EGRESS_ALLOW", nor any other term to add`);
    ok(s.includes(`Correct ${knob}, which did not parse`) && s.includes("declare the endpoint local (OB1_CHAT_LOCAL=1) if it is"),
      `${what}: it says to correct ${knob}, and keeps declaring the endpoint local, which works under any policy`);
    ok(blanketGate({ endpoint: local, policy, units: ROW_UNITS, verb: "extracted", localKnobKey: "OB1_LLM_LOCAL" }) === null,
      `${what}: a local endpoint still proceeds`);
  }
}

// The profile (db/bio-profile.ts): ALLOW_ADVICE, printed after each refusal.
{
  ok(allowAdvice(deny) === ALLOW_ADVICE && allowAdvice(resolveEgressPolicy({ OB1_EGRESS_ALLOW: "type:capture" })) === ALLOW_ADVICE,
    "bio-profile: under a policy that parses, the advice is ALLOW_ADVICE, word for word");
  for (const { what, env, knob } of UNPARSED) {
    const s = allowAdvice(resolveEgressPolicy(env));
    ok(s.startsWith(`correct ${knob}, which did not parse`) && s.endsWith("or declare the chat endpoint local (OB1_LLM_LOCAL=1) if it is.") && !suggestsTerm(s),
      `bio-profile, ${what}: the advice says to correct ${knob}, keeps the local knob, and suggests no allow term (${s})`);
  }
}

// board-sync (db/sync-linear.ts): the up-front refusal of an endpoint refused wholesale.
{
  ok(wholesaleAdvice(deny) === "Declare the endpoint local (OB1_LLM_LOCAL=1 / OB1_CHAT_LOCAL=1) when it is, allow this writer (OB1_EGRESS_ALLOW=actor:board-sync), or pass --allow-refused to land every ticket without the refused call's result on purpose.",
    "board-sync: under a policy that parses, the advice is as it was, word for word");
  for (const { what, env, knob } of UNPARSED) {
    const s = wholesaleAdvice(resolveEgressPolicy(env));
    ok(s.startsWith(`Correct ${knob}, which did not parse`) && s.includes("declare the endpoint local (OB1_LLM_LOCAL=1 / OB1_CHAT_LOCAL=1) when it is") && s.includes("--allow-refused") && !suggestsTerm(s),
      `board-sync, ${what}: the advice says to correct ${knob}, keeps the local knobs and --allow-refused, and suggests no allow term (${s})`);
  }
}

// metadata-norm (db/metadata-norm.ts): the advice when every candidate was refused, and the refusal before any read.
{
  const chat = providerEndpoint("https://api.openai.com", "k", false);
  const at = (egress: ReturnType<typeof resolveEgressPolicy>) => ({ egress, chat });
  ok(refusalAdvice(at(deny), undefined) === "the egress policy (deny) lets no candidate out: nothing was sent. Allow actor:<the worker key's name> (set OB1_WORKER_KEY) in OB1_EGRESS_ALLOW, or, only if the chat endpoint runs on this box, declare it local (OB1_LLM_LOCAL=1).",
    "metadata-norm: under the default deny, the advice is as it was, word for word");
  ok(nothingLeavesLine("the reason", resolveEgressPolicy({ OB1_EGRESS_ALLOW: "actor:w" }), undefined) === "  the reason. An actor: term wants OB1_WORKER_KEY set. Nothing was read or sent.",
    "metadata-norm: under a policy that parses, the refusal before any read is as it was, word for word");
  for (const { what, env, knob } of UNPARSED) {
    const policy = resolveEgressPolicy(env);
    const s = refusalAdvice(at(policy), undefined);
    ok(s.startsWith("the egress policy did not parse") && s.includes(`Correct ${knob}, which did not parse`) && s.includes("declare the chat endpoint local (OB1_LLM_LOCAL=1) only if it runs on this box") && !suggestsTerm(s),
      `metadata-norm, ${what}: refusalAdvice says to correct ${knob}, keeps the local knob, and suggests no allow term (${s})`);
    const line = nothingLeavesLine(egressRefusal(chat, policy, ROW_UNITS) ?? "", policy, undefined);
    ok(line.includes(policy.problems[0]) && line.includes(`Correct ${knob}, which did not parse`) && !suggestsTerm(line),
      `metadata-norm, ${what}: the refusal before any read names the problem and suggests no actor: term (${line})`);
  }
}

// ---------------------------------------------------------------------------
// regateMessage — the identity re-gate wording.
// ---------------------------------------------------------------------------
{
  const reason = egressRefusal(remote, deny, ROW_UNITS)!;
  const msg = regateMessage("extracted", reason);
  ok(msg.startsWith("Nothing would be extracted: ") && msg.endsWith(" — the worker key did not resolve, so the pass carries no actor for an actor: term to name."),
    "the re-gate names the pass's verb and says the key did not resolve to an actor");
  ok(msg.includes(reason), "the re-gate carries the gate's own reason");
}

// ---------------------------------------------------------------------------
// egressDescription — one banner line, delegating to describeEgress.
// ---------------------------------------------------------------------------
{
  const line = egressDescription(remote, deny, "OB1_CHAT_LOCAL");
  ok(/deny/.test(line) && /api\.openai\.com/.test(line), "the banner line says what the gate does for the endpoint");
  ok(/is declared local \(OB1_LLM_LOCAL\)/.test(egressDescription(local, deny, "OB1_LLM_LOCAL")), "a local endpoint's banner says the gate does not apply");
}

// ---------------------------------------------------------------------------
// classifyError — the claim workers' provider-error classifier (SMD-2303). The
// shared rules, and the one rule extract adds behind maxTokensFatal.
// ---------------------------------------------------------------------------
{
  ok(classifyError({ name: "TimeoutError" }) === "thought", "a timeout is the thought's — retried later");
  ok(classifyError({ message: "the request timed out" }) === "thought", "a 'timed out' message is the thought's too");
  ok(classifyError({ status: 429 }) === "transient", "a 429 is transient");
  ok(classifyError({ status: 503 }) === "transient", "a 5xx is transient");
  ok(classifyError({ message: "connect ECONNREFUSED 127.0.0.1" }) === "transient", "a dropped connection is transient");
  ok(classifyError({ status: 401 }) === "fatal", "a 401 (the key) is fatal");
  ok(classifyError({ status: 404 }) === "fatal", "a 404 (the model) is fatal");
  ok(classifyError({ status: 400, message: "bad request shape" }) === "fatal", "a 400 that is not about length is fatal");
  ok(classifyError({ status: 307 }) === "fatal" && classifyError({ status: 301 }) === "fatal", "a redirect, which no call follows, is fatal: the base redirects every call (SMD-2908)");
  ok(classifyError({}) === "thought", "an error the rules do not recognise is the thought's");
  // The decision tier's 422 (SMD-3326): one decision it cannot read faithfully, so this thought's — recorded failed —
  // where any other 422 (a chat endpoint's) still stops the pass as a request every thought would send.
  const refused = new DecisionRefused("Decision request to http://127.0.0.1:8022/decide failed: 422 {\"error\":\"decision 0: its context is 40000 tokens\"}", "decision 0");
  ok(refused instanceof ProviderError && refused.status === 422 && refused.kind === "http" && refused.name === "ProviderError",
    "a DecisionRefused is still a ProviderError of kind http and status 422");
  ok(classifyError(refused) === "thought" && followClassify(refused) === "thought",
    "the decision tier's 422 is the thought's, to classifyError and to a follower alike");
  const chat422 = new ProviderError("Chat request failed: 422 unprocessable", "http", 422);
  ok(classifyError(chat422) === "fatal" && followClassify(chat422) === "probe-decides",
    "…and any other 422 is as before: fatal, and a probe decides it under --follow");
  // The one rule extract adds: a 400 about the answer budget. Without the option
  // it reads as this thought's length (refusesLength matches "tokens") and is the
  // thought's; with it, it names the request and is fatal — stop the whole pass.
  const budget = { status: 400, message: "max_tokens must be at most 4096" };
  ok(classifyError(budget) === "thought", "a max_tokens 400 is the thought's by default (consolidate)");
  ok(classifyError(budget, { maxTokensFatal: true }) === "fatal", "…and fatal under maxTokensFatal (extract) — the same request fails every thought");
  ok(TRANSIENT_PAUSES_MS.length === 3 && TRANSIENT_PAUSES_MS[0] === 5_000, "the transient back-off is three pauses starting at 5 s");
}

// ---------------------------------------------------------------------------
// withProviderRetry — bio-profile's, metadata-norm's and weekly-digest's one retry (SMD-5544). The pauses are cut
// short by splicing TRANSIENT_PAUSES_MS in place, as test-live.ts does, after this module loaded it: the retry reads
// the array as it runs. Each line names the host, the status or the code, and never the provider's words or the URL.
// ---------------------------------------------------------------------------
{
  const saved = [...TRANSIENT_PAUSES_MS];
  TRANSIENT_PAUSES_MS.splice(0, saved.length, 1, 2, 3);
  try {
    const base = "https://llm.example.test/v1?key=in-the-query";
    const echoed = '{"error":"overloaded","prompt":"a thought the call carried"}';
    const lines: string[] = [];
    const say = (line: string) => lines.push(line);
    const leaks = (l: string) => /in-the-query|a thought the call carried|overloaded|https?:|\/v1/.test(l);

    // A transient failure on every attempt: retried once per pause, then thrown as it came.
    const busy = new ProviderError(`Chat completion request to ${base} failed: 503 ${echoed}`, "http", 503, echoed);
    let calls = 0;
    const started = Date.now();
    let thrown: unknown = null;
    await withProviderRetry("synthesis", base, () => { calls++; return Promise.reject(busy); }, undefined, say).catch((e) => { thrown = e; });
    ok(thrown === busy, "a transient failure still there after the last pause is thrown, the provider's own error");
    ok(calls === 1 + TRANSIENT_PAUSES_MS.length, `a transient failure is retried once per pause: ${1 + TRANSIENT_PAUSES_MS.length} calls (${calls})`);
    ok(lines.length === 3 && lines.every((l, i) => l === `  synthesis: transient failure (llm.example.test answered 503); retrying in ${TRANSIENT_PAUSES_MS[i] / 1000}s`),
      `each retry says the label, the host and the status, and the pause spliced in, not the 5 s the module loaded (${JSON.stringify(lines)})`);
    ok(Date.now() - started < 5_000, "the spliced pauses are the ones slept: the default is the array, read as the retry runs");
    ok(!lines.some(leaks), "no retry line holds the provider's body, the base URL or its query (SMD-5544: the message held both)");

    // A connection the runtime dropped, then an answer: retried once, the answer returned.
    lines.length = 0;
    calls = 0;
    const refused = Object.assign(new TypeError("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused", path: `${base}/chat/completions` });
    const answer = await withProviderRetry("telegram", base, () => (++calls === 1 ? Promise.reject(refused) : Promise.resolve("sent")), undefined, say);
    ok(answer === "sent" && calls === 2, "a dropped connection is retried, and the answer after it returned");
    ok(lines.length === 1 && lines[0] === "  telegram: transient failure (llm.example.test: ConnectionRefused); retrying in 0.001s",
      `a connection's failure is said by the runtime's code and the host (${JSON.stringify(lines)})`);

    // A caller's own error carrying a status (weekly-digest's Telegram call), its message holding the body.
    lines.length = 0;
    const limited = Object.assign(new Error(`Telegram sendMessage failed: 429 ${echoed}`), { status: 429 });
    await withProviderRetry("telegram", base, () => Promise.reject(limited), [1], say).catch(() => {});
    ok(lines.length === 1 && lines[0] === "  telegram: transient failure (llm.example.test answered 429); retrying in 0.001s" && !lines.some(leaks),
      `a status on a caller's own error is said as the provider's is, and its message is not (${JSON.stringify(lines)})`);

    // providerFailure's other words, which lint-sweep.ts's providerReason says too beneath its hints: the host alone,
    // cut of its query, for a body, a refused egress and a failure off the allowlist.
    ok(providerHost(base) === "llm.example.test", "providerHost cuts the query before it names the host");
    const bodyWords = providerFailure(new ProviderError(`${base} answered 200 with a body that is not JSON`, "body", 200, echoed), base);
    const egressWords = providerFailure(new ProviderError(`Chat completion: refused by the egress gate for ${base}`, "egress"), base);
    const oddWords = providerFailure(Object.assign(new Error(echoed), { code: "not a code!" }), base);
    ok(bodyWords === "llm.example.test's answer could not be read" && egressWords === "the egress gate refused the call to llm.example.test"
      && oddWords === "llm.example.test: the request failed" && ![bodyWords, egressWords, oddWords].some(leaks),
      `a body, a refused egress and a code off the allowlist are said in this code's words alone (${JSON.stringify([bodyWords, egressWords, oddWords])})`);

    // A non-transient failure is thrown at once: no retry, no line.
    for (const [what, e] of [
      ["a 401 (the key)", new ProviderError(`Chat completion request to ${base} failed: 401 ${echoed}`, "http", 401, echoed)],
      ["a timeout (the thought's)", new ProviderError(`Chat completion request to ${base} timed out after 1 s (OB1_LLM_TIMEOUT)`, "timeout")],
      ["a refused egress", new ProviderError("Chat completion: the egress gate refused the call", "egress")],
    ] as const) {
      lines.length = 0;
      calls = 0;
      let got: unknown = null;
      await withProviderRetry("synthesis", base, () => { calls++; return Promise.reject(e); }, undefined, say).catch((x) => { got = x; });
      ok(got === e && calls === 1 && lines.length === 0, `${what} is thrown at once, not retried (${calls} call(s), ${lines.length} line(s))`);
    }

    // The pauses a caller passes, in place of the default.
    calls = 0;
    await withProviderRetry("synthesis", base, () => { calls++; return Promise.reject(busy); }, [1], () => {}).catch(() => {});
    ok(calls === 2, `a caller's own pauses are the ones counted: one pause, two calls (${calls})`);
  } finally {
    TRANSIENT_PAUSES_MS.splice(0, TRANSIENT_PAUSES_MS.length, ...saved);
  }
}

// ---------------------------------------------------------------------------
// workerIdentity — the cases that refuse or warn before a store is opened, so no
// database is needed (the URL is never dialled). The resolve cases (a valid key,
// a REVOKED one) need resolve_agent and live in test-live.ts.
// ---------------------------------------------------------------------------
const UNUSED_URL = "postgres://unused@127.0.0.1:1/none";
{
  const warned: string[] = [];
  const noKey = await workerIdentity(UNUSED_URL, {}, { noKeyWarning: "  ⚠  no key here", warn: (l) => warned.push(l) });
  ok(noKey.ok && noKey.identity.agentId === null && noKey.identity.keyName === undefined, "no worker key: the identity is empty — the pass carries no agent");
  ok(warned.length === 1 && warned[0] === "  ⚠  no key here", "no worker key: the caller's own warning is printed");

  const noAccessKeys = await workerIdentity(UNUSED_URL, { OB1_WORKER_KEY: "raw" }, { noKeyWarning: "unused" });
  ok(!noAccessKeys.ok && /OB1_WORKER_KEY is set but MCP_ACCESS_KEYS is not/.test(noAccessKeys.message), "a key set with no MCP_ACCESS_KEYS is refused, and the message says why");

  const notListed = await workerIdentity(UNUSED_URL, { OB1_WORKER_KEY: "raw", MCP_ACCESS_KEYS: `someone:write:${hashKey("a-different-key")}` }, { noKeyWarning: "unused" });
  ok(!notListed.ok && /OB1_WORKER_KEY is not one of the keys in MCP_ACCESS_KEYS/.test(notListed.message), "a key absent from MCP_ACCESS_KEYS is refused — the server would refuse it too");
  // A forwarder (SMD-2284) is refused before a store is opened: no identity, and no `forward` row for 049's CHECK.
  const forwarder = await workerIdentity(UNUSED_URL, { OB1_WORKER_KEY: "raw", MCP_ACCESS_KEYS: `mcp-forwarder:forward:${hashKey("raw")}` }, { noKeyWarning: "unused" });
  ok(!forwarder.ok && /"mcp-forwarder", a forward-scope key — it is no caller's and names no worker/.test(forwarder.message) && /bun keygen\.ts --name <worker> --scope capture/.test(forwarder.message), `a forwarder key is refused as the worker's identity, with a keygen line that runs (${forwarder.ok ? "accepted" : forwarder.message.trim().slice(0, 80)})`);
  // The run path's two keys (SMD-5499) are refused as a forwarder's is: no caller's, and no worker's.
  for (const scope of ["run", "coordinate"]) {
    const service = await workerIdentity(UNUSED_URL, { OB1_WORKER_KEY: "raw", MCP_ACCESS_KEYS: `the-${scope}:${scope}:${hashKey("raw")}` }, { noKeyWarning: "unused" });
    ok(!service.ok && new RegExp(`"the-${scope}", a ${scope}-scope key — it is no caller's and names no worker`).test(service.message), `a ${scope} key is refused as the worker's identity (${service.ok ? "accepted" : service.message.trim().slice(0, 80)})`);
  }
  // One digest listed twice, a forwarder first (preflight fails the config): the worker takes the caller's record, as the server does — not refused.
  const twice = await workerIdentity(UNUSED_URL, { OB1_WORKER_KEY: "raw", MCP_ACCESS_KEYS: `mcp-forwarder:forward:${hashKey("raw")},laptop:write:${hashKey("raw")}` }, { noKeyWarning: "unused", warn: () => {} });
  ok(twice.ok, `a digest listed as a forwarder and as a write key is the write key here, as the server picks it (${twice.ok ? "accepted" : twice.message.trim().slice(0, 60)})`);
}

// ---------------------------------------------------------------------------
// workerIdentity and a read-scope key (SMD-2667): the server registers no write
// tool for one, and a worker writes under its key's agent, so it is refused
// before the registry is asked; a capture or write key is resolved as before.
// The registry's lookup is a stand-in that records what it is asked.
// ---------------------------------------------------------------------------
{
  const asked: { label: string; scope: string }[] = [];
  const resolve = async (a: { keyHash: string; label: string; scope: string }) => {
    asked.push({ label: a.label, scope: a.scope });
    return { ok: true as const, agentId: `agent-of-${a.label}`, label: a.label, created: false, rotated: false, labelConflict: false };
  };
  const withKeys = (keys: string) => ({ OB1_WORKER_KEY: "raw", MCP_ACCESS_KEYS: keys });

  const lines: string[] = [];
  const reader = await workerIdentity(UNUSED_URL, withKeys(`reader:read:${hashKey("raw")}`), { noKeyWarning: "unused", write: (l) => lines.push(l), warn: (l) => lines.push(l), resolve });
  ok(!reader.ok && /OB1_WORKER_KEY is "reader", a read-scope key/.test(reader.message) && /capture or write key/.test(reader.message) && /bun keygen\.ts --name <worker> --scope capture \(or write\)/.test(reader.message),
    `a read-scope worker key is refused, the message naming the key, its scope and that a capture or write key works (${reader.ok ? "accepted" : reader.message.trim().slice(0, 80)})`);
  ok(asked.length === 0 && lines.length === 0, `…before the registry is asked: no lookup, no agent line, no warning (${asked.length} asked: ${asked.map((a) => `${a.label}/${a.scope}`).join(",")})`);
  // The store's own path is not opened either: a lookup of the closed port would throw under `outage`.
  let thrownAtLookup: unknown = null;
  const readerStore = await workerIdentity(UNUSED_URL, withKeys(`reader:read:${hashKey("raw")}`), { noKeyWarning: "unused", warn: () => {}, outage: () => true }).catch((e) => { thrownAtLookup = e; return null; });
  ok(readerStore !== null && !readerStore.ok && thrownAtLookup === null, `…and without a stand-in no store is opened: the refusal is returned, no lookup thrown (${(thrownAtLookup as Error | null)?.message ?? "none thrown"})`);

  for (const scope of ["capture", "write"]) {
    asked.length = 0;
    const said: string[] = [];
    const worker = await workerIdentity(UNUSED_URL, withKeys(`the-${scope}:${scope}:${hashKey("raw")}`), { noKeyWarning: "unused", write: (l) => said.push(l), warn: (l) => said.push(l), resolve });
    ok(worker.ok && worker.identity.agentId === `agent-of-the-${scope}` && worker.identity.keyName === `the-${scope}`
      && asked.length === 1 && asked[0].label === `the-${scope}` && asked[0].scope === scope
      && said.length === 1 && said[0] === `  agent:  the-${scope} (${scope}, agent-of-the-${scope})`,
      `a ${scope}-scope worker key is resolved as before: the registry asked once with its name and scope, the agent line said (${worker.ok ? said.join(" | ") : worker.message.trim().slice(0, 80)})`);
  }

  // One digest listed twice (preflight fails the config): the first record of a scope that works is taken, whichever comes first.
  for (const keys of [`reader:read:${hashKey("raw")},laptop:write:${hashKey("raw")}`, `laptop:write:${hashKey("raw")},reader:read:${hashKey("raw")}`, `reader:read:${hashKey("raw")},laptop:capture:${hashKey("raw")},desk:write:${hashKey("raw")}`]) {
    asked.length = 0;
    const both = await workerIdentity(UNUSED_URL, withKeys(keys), { noKeyWarning: "unused", write: () => {}, resolve });
    ok(both.ok && both.identity.keyName === "laptop" && asked.length === 1 && asked[0].label === "laptop",
      `a digest listed as a read key and as a capture or write key is the latter (${keys.split(",").map((k) => k.split(":").slice(0, 2).join(":")).join(", ")}: ${asked.map((a) => `${a.label}/${a.scope}`).join(",") || (both.ok ? "none asked" : both.message.trim().slice(0, 60))})`);
  }
  // Listed as a service's key and a read key, nothing works: the read key is the one named, and the registry is not asked.
  asked.length = 0;
  const serviceAndReader = await workerIdentity(UNUSED_URL, withKeys(`mcp-forwarder:forward:${hashKey("raw")},reader:read:${hashKey("raw")}`), { noKeyWarning: "unused", write: () => {}, resolve });
  ok(!serviceAndReader.ok && /"reader", a read-scope key/.test(serviceAndReader.message) && asked.length === 0,
    `a digest listed as a forwarder and as a read key is refused, naming the read key, the registry not asked (${serviceAndReader.ok ? "accepted" : serviceAndReader.message.trim().slice(0, 80)})`);
}

// ---------------------------------------------------------------------------
// databaseUnavailable, outageWait, waitOut — a follower waits a database
// outage out (SMD-2599). The error shapes are Bun 1.4's, measured against a
// restarted, stopped and unreachable Postgres.
// ---------------------------------------------------------------------------
{
  const pg = (code: string, errno?: string) => ({ name: "PostgresError", code, ...(errno ? { errno } : {}), message: "m" });
  ok(databaseUnavailable(pg("ERR_POSTGRES_CONNECTION_REFUSED")) && databaseUnavailable(pg("ERR_POSTGRES_CONNECTION_CLOSED")) && databaseUnavailable(pg("ERR_POSTGRES_CONNECTION_TIMEOUT")),
    "a connection refused, closed or timed out is the database unavailable");
  ok(databaseUnavailable(pg("ERR_POSTGRES_SERVER_ERROR", "57P03")) && databaseUnavailable(pg("ERR_POSTGRES_SERVER_ERROR", "57P01")) && databaseUnavailable(pg("ERR_POSTGRES_SERVER_ERROR", "08006")) && databaseUnavailable(pg("ERR_POSTGRES_SERVER_ERROR", "53300")),
    "the server starting up or shutting down, a connection exception and too many connections are the database unavailable");
  ok(!databaseUnavailable(pg("ERR_POSTGRES_SYNTAX_ERROR", "42601")) && !databaseUnavailable(pg("ERR_POSTGRES_SERVER_ERROR", "42883")) && !databaseUnavailable(pg("ERR_POSTGRES_SERVER_ERROR", "28P01")),
    "a syntax error, a missing function and a password refused are not — the run still ends on them");
  // An error no wait mends ends a follower; a passing one costs a worker its poll (review pass 4).
  ok(databasePermanent(pg("ERR_POSTGRES_SERVER_ERROR", "42883")) && databasePermanent(pg("ERR_POSTGRES_SERVER_ERROR", "42501")) && databasePermanent(pg("ERR_POSTGRES_SERVER_ERROR", "28P01")) && databasePermanent(pg("ERR_POSTGRES_SERVER_ERROR", "3D000")),
    "a function missing, a privilege revoked, a password refused and a database gone are permanent");
  ok(!databasePermanent(pg("ERR_POSTGRES_SERVER_ERROR", "57014")) && !databasePermanent(pg("ERR_POSTGRES_SERVER_ERROR", "55P03")) && !databasePermanent(pg("ERR_POSTGRES_SERVER_ERROR", "40001")) && !databasePermanent(pg("ERR_POSTGRES_SERVER_ERROR", "53200")) && !databasePermanent(pg("ERR_POSTGRES_CONNECTION_REFUSED")),
    "a statement or lock timeout, a serialization failure, out of memory and a connection refused are not");
  ok(!databaseUnavailable({ name: "Error", code: "ERR_POSTGRES_CONNECTION_REFUSED" }) && !databaseUnavailable(null) && !databaseUnavailable({ message: "connect ECONNREFUSED" }),
    "nor is an error that is not the client's — a provider's dropped connection is classifyError's");
  ok(outageWait(0) === 5_000 && outageWait(1) === 10_000 && outageWait(5) === 160_000 && outageWait(6) === 300_000 && outageWait(1e6) === 300_000,
    "the wait between checks is 5 s, doubling, at most 5 min");

  // The schedule without the wall clock: each sleep recorded, the check down twice, then up.
  const slept: number[] = [];
  const sleep = async (ms: number) => { slept.push(ms); };
  let checks = 0;
  const back = await waitOut({ check: async () => { if (++checks < 3) throw pg("ERR_POSTGRES_CONNECTION_REFUSED"); }, outage: databaseUnavailable, wake: new AbortController().signal, sleep });
  ok(back && checks === 3 && slept.join(",") === "5000,10000,20000", `waitOut checks after each wait until the check answers (${slept.join(",")}, ${checks} checks)`);
  const woken = new AbortController();
  const stopped = await waitOut({ check: async () => { throw pg("ERR_POSTGRES_CONNECTION_REFUSED"); }, outage: databaseUnavailable, wake: woken.signal, sleep: async () => { woken.abort(); } });
  ok(!stopped, "a stop during the wait ends it: false, no check made after it");
  let thrown: unknown = null;
  await waitOut({ check: async () => { throw pg("ERR_POSTGRES_SERVER_ERROR", "28P01"); }, outage: databaseUnavailable, wake: new AbortController().signal, sleep }).catch((e) => { thrown = e; });
  ok((thrown as { errno?: string } | null)?.errno === "28P01", "a check that fails for another reason is thrown, not waited on for ever");

  // throughOutage: the statement again after each wait — its own check, on
  // the schedule carried across tries — the outage said once and its end
  // once; null on a stop; another error thrown (SMD-2752).
  const lines: string[] = [];
  const say = { out: (l: string) => lines.push(`out${l}`), err: (l: string) => lines.push(`err${l}`) };
  let runs = 0;
  const waited: number[] = [];
  const twiceDown = await throughOutage(async () => { if (++runs < 4) throw pg("ERR_POSTGRES_CONNECTION_REFUSED"); return "rows"; }, { wake: new AbortController().signal, said: { down: false }, ...say, sleep: async (ms) => { waited.push(ms); } });
  ok(twiceDown === "rows" && runs === 4 && waited.join(",") === "5000,10000,20000" && lines.length === 2 && /^err {2}the database is not answering \(m\) — waiting for it$/.test(lines[0]) && lines[1] === "out  the database answers again",
    `throughOutage runs the statement again after each wait, the waits doubling across tries, saying the outage and its end once each (${runs} runs, waits ${waited.join(",")}: ${lines.join(" | ")})`);
  const ended = new AbortController();
  const none = await throughOutage(async () => { throw pg("ERR_POSTGRES_CONNECTION_REFUSED"); }, { wake: ended.signal, said: { down: false }, ...say, sleep: async () => { ended.abort(); } });
  ok(none === null, "a stop during throughOutage's wait gives null");
  let other: unknown = null;
  await throughOutage(async () => { throw pg("ERR_POSTGRES_SERVER_ERROR", "42P01"); }, { wake: new AbortController().signal, said: { down: false }, ...say, sleep: async () => {} }).catch((e) => { other = e; });
  ok((other as { errno?: string } | null)?.errno === "42P01", "a statement that fails for another reason is thrown by throughOutage, not retried");

  // The start refusals the sleep scheduler ends on, and those it retries once
  // a pass got through its start (SMD-2752): a lookup that did not name the
  // key may name it next time, so it is retried, not ended on (review pass 1).
  ok([...PERMANENT_REFUSALS].sort().join(",") === "egress,identity,key,model-switch,tables,usage" && !PERMANENT_REFUSALS.has("lookup") && !PERMANENT_REFUSALS.has("model") && !PERMANENT_REFUSALS.has("provider")
    && probeRefusal({ state: "missing", why: "" }) === "model" && probeRefusal({ state: "refused", why: "" }) === "provider",
    `the permanent start refusals are usage, egress, tables, identity, key and model-switch (a re-embed follower never switches the model, SMD-2679) — not model, provider or lookup; a probe's missing model is "model", its refusal "provider" (${[...PERMANENT_REFUSALS].join(",")})`);

  // The lookup's predicate: an outage but too many connections, which the
  // lookup's own connection meets while the pass's pool answers (review pass 2).
  ok(lookupOutage(pg("ERR_POSTGRES_CONNECTION_REFUSED")) && lookupOutage(pg("ERR_POSTGRES_SERVER_ERROR", "57P03")) && !lookupOutage(pg("ERR_POSTGRES_SERVER_ERROR", "53300")) && databaseUnavailable(pg("ERR_POSTGRES_SERVER_ERROR", "53300")) && !lookupOutage(pg("ERR_POSTGRES_SERVER_ERROR", "42P01")),
    "the key's lookup waits on a database refused or starting up, not on too many connections, which a follower's statements still wait on");

  // workerIdentity's lookup with the database not answering (a closed port):
  // warned about and unattributed by default, thrown under `outage` for a
  // follower's start to wait out (SMD-2752).
  const listed = { OB1_WORKER_KEY: "raw", MCP_ACCESS_KEYS: `sleeper:capture:${hashKey("raw")}` };
  const warnedDown: string[] = [];
  const unattributed = await workerIdentity(UNUSED_URL, listed, { noKeyWarning: "unused", warn: (l) => warnedDown.push(l) });
  let lookup: unknown = null;
  await workerIdentity(UNUSED_URL, listed, { noKeyWarning: "unused", warn: () => {}, outage: databaseUnavailable }).catch((e) => { lookup = e; });
  ok(unattributed.ok && unattributed.identity.agentId === null && warnedDown.some((l) => /could not resolve the worker's identity/.test(l)) && databaseUnavailable(lookup),
    `a lookup with the database down warns and goes on unattributed, and under \`outage\` throws for the caller to wait out (${(lookup as Error | null)?.message ?? "not thrown"})`);
}

// ---------------------------------------------------------------------------
// modelMissing, probeChat, probeUntil, ProviderOutage — a follower waits a
// provider outage out (SMD-2599). A stub on the loopback answers the probe
// the way each provider does.
// ---------------------------------------------------------------------------
{
  const thrown = (status: number, words: string) => Object.assign(new Error(`Extraction request to http://h:1/v1 failed: ${status} ${words}`), { status });
  ok(modelMissing(thrown(404, '{"error":{"message":"model \\"qwen2.5:7b\\" not found, try pulling it first"}}')), "Ollama's 404 for a model it has not pulled is the model missing");
  ok(modelMissing(thrown(404, '{"error":{"message":"The model `gpt-x` does not exist or you do not have access to it.","code":"model_not_found"}}')), "OpenAI's and vLLM's 404 naming the model is the model missing");
  ok(modelMissing({ status: 404, body: "model_not_found" }), "a ProviderError's body is read too");
  ok(!modelMissing(thrown(404, "404 page not found")) && !modelMissing(thrown(400, 'model "x" not found')) && !modelMissing(thrown(401, "model not found")),
    "a bare 404 is a wrong base URL, and a model named under another status is not this — both stay fatal");
  ok(!modelMissing(Object.assign(new Error("Extraction request to http://model-not-found.example/v1 failed: 404 page not found"), { status: 404 })),
    "the base URL in the message's lead is not read as the provider's words");
  ok(timedOut({ name: "TimeoutError" }) && timedOut({ message: "the request timed out" }) && !timedOut({ status: 503, message: "overloaded" }), "timedOut reads classifyError's timeout rule");

  // The probe against a stub that answers as told; it records what it was sent.
  let answer: () => Response = () => Response.json({ choices: [{ message: { content: "OK" } }] });
  let sent: { model?: string; max_tokens?: number; messages?: { content: string }[] } = {};
  const stub = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { sent = await req.json(); return answer(); } });
  const at = { base: `http://127.0.0.1:${stub.port}/v1`, headers: { "content-type": "application/json" } };
  try {
    const up = await probeChat(at, "stub-model", 2000);
    ok(up.state === "up" && sent.model === "stub-model" && sent.max_tokens === 1 && sent.messages?.[0]?.content === PROBE_PROMPT, `a 200 is up; the probe is one token of the fixed prompt to the model (${JSON.stringify(sent).slice(0, 120)})`);
    // Out unanswered only when no answer came within the limit or its body never arrived (SMD-3306 PR 6b-1's review
    // pass 8): a refused connection or an answer that errs is out, not unanswered.
    answer = () => new Response('{"error":{"message":"overloaded"}}', { status: 503 });
    const out = await probeChat(at, "m", 2000);
    ok(out.state === "out" && out.why.startsWith("503 ") && out.unanswered === undefined, `a 503 is out, answered (${JSON.stringify(out)})`);
    answer = () => new Response("request timeout", { status: 408 });
    const timeout408 = await probeChat(at, "m", 2000);
    ok(timeout408.state === "out" && timeout408.why.startsWith("408 "), `a 408 is out, the provider's outage as followClassify reads it, not up (SMD-3311; ${JSON.stringify(timeout408)})`);
    answer = () => new Response('{"error":{"message":"model \\"m\\" not found, try pulling it first"}}', { status: 404 });
    ok((await probeChat(at, "m", 2000)).state === "missing", "a 404 naming the model is missing");
    answer = () => new Response("404 page not found", { status: 404 });
    ok((await probeChat(at, "m", 2000)).state === "refused", "a bare 404 is refused (the base URL)");
    answer = () => new Response('{"error":"invalid api key"}', { status: 401 });
    ok((await probeChat(at, "m", 2000)).state === "refused", "a 401 is refused (the key)");
    answer = () => new Response('{"error":"max_tokens is not supported, use max_completion_tokens"}', { status: 400 });
    ok((await probeChat(at, "m", 2000)).state === "up", "another 4xx is up: the provider answered, and the next real call judges it");
    answer = () => new Response(new ReadableStream({ start() {} }), { status: 200 });
    const hung = await probeChat({ ...at }, "m", 300);
    ok(isOut(hung) && hung.unanswered === true, `a provider that does not answer within the deadline is out, unanswered (${JSON.stringify(hung)})`);
    // A 200 whose body starts and then stalls: hung mid-answer, not up (review pass 2).
    answer = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"choices":')); } }), { status: 200 });
    const stalled = await probeChat({ ...at }, "m", 500);
    ok(stalled.state === "out" && stalled.unanswered === true, `a 200 whose answer never arrives is out, unanswered, not up (${JSON.stringify(stalled)})`);
  } finally {
    stub.stop(true);
  }
  const gone = await probeChat({ base: `http://127.0.0.1:${stub.port}/v1`, headers: {} }, "m", 2000);
  ok(gone.state === "out" && gone.unanswered === undefined, `nothing listening is out, refused, not unanswered (${JSON.stringify(gone).slice(0, 100)})`);

  // probeUntil on the schedule, without the wall clock.
  const slept: number[] = [];
  const states: Probe[] = [{ state: "out", why: "503" }, { state: "missing", why: "pulling" }, { state: "up" }];
  const back = await probeUntil(async () => states.shift() as Probe, new AbortController().signal, (p) => !isOut(p), async (ms: number) => { slept.push(ms); });
  ok(back?.state === "up" && slept.join(",") === "5000,10000,20000", `an outage's wait goes through out and missing until up (${slept.join(",")})`);
  const refusedEnds = await probeUntil(async () => ({ state: "refused", why: "401" }), new AbortController().signal, (p) => !isOut(p), async () => {});
  ok(refusedEnds?.state === "refused", "a refused probe ends an outage's wait too: the next real call meets the refusal and ends the run");
  // The start's wait settles on anything but out: a model unserved once the provider answers ends it, for the refusal (review pass 2).
  const startStates: Probe[] = [{ state: "out", why: "ECONNREFUSED" }, { state: "missing", why: "404 model not found" }];
  const startEnds = await probeUntil(async () => startStates.shift() as Probe, new AbortController().signal, (p) => p.state !== "out", async () => {});
  ok(startEnds?.state === "missing", `the start's wait ends on a missing model, not waiting on it for ever (${JSON.stringify(startEnds)})`);
  const woken = new AbortController();
  ok((await probeUntil(async () => ({ state: "out", why: "x" }), woken.signal, (p) => !isOut(p), async () => { woken.abort(); })) === null, "a stop during the wait is null");
  ok(missingModelIs(Object.assign(new Error('Extraction request to http://h/v1 failed: 404 {"error":{"message":"model \\"big-model\\" not found"}}'), { status: 404 }), "big-model")
     && !missingModelIs(Object.assign(new Error('Extraction request to http://h/v1 failed: 404 {"error":{"message":"model \\"big-model\\" not found"}}'), { status: 404 }), "small-model"),
     "missingModelIs names which model a 404 was for");

  // The outage's rule: back to the pool, unless the same thought fails again right after a probe answered.
  const o = new ProviderOutage();
  ok(o.begin("503", "A") === "outage" && o.reason === "503", "a first error past the pauses begins an outage");
  ok(o.begin("503 again", "B") === "outage" && o.reason === "503", "another worker's thought joins it, keeping the first reason");
  o.end();
  ok(o.reason === null, "a probe that answers ends it");
  ok(o.begin("503", "A") === "thought", "the same thought failing again right after is its own: recorded failed");
  ok(o.begin("503", "C") === "outage", "another thought's error begins a new outage");
  o.end();
  ok(o.begin("503", "B") === "outage", "a thought from an earlier outage is not a suspect after a newer one");
  o.end();
  o.settled("B");
  ok(o.begin("503", "B") === "outage", "a thought that finished meanwhile is a suspect no longer");

  // "Right after" is a window from the probe that answered (review pass 1).
  let clock = 0;
  const w = new ProviderOutage(() => clock);
  w.begin("503", "D");
  clock = 1_000;
  w.end();
  clock = 1_000 + SUSPECT_WINDOW_MS;
  ok(w.begin("503", "D") === "thought", "a suspect failing again at the window's edge is its own");
  w.begin("503", "E");
  w.end();
  clock += SUSPECT_WINDOW_MS + 1;
  ok(w.begin("503", "E") === "outage", "a suspect meeting an outage past the window is in an outage like any other thought");
  // A caller's own window, longer than 15 minutes, its calls outrunning the claim passes' (SMD-3306 PR 6b-1's review pass 3).
  let longClock = 0;
  const long = new ProviderOutage(() => longClock, SUSPECT_WINDOW_MS * 4);
  long.begin("500", "L");
  long.end();
  longClock = SUSPECT_WINDOW_MS * 4;
  ok(long.begin("500", "L") === "thought", "a caller's own window holds a suspect past the claim passes' 15 minutes");
  long.begin("500", "M");
  long.end();
  longClock += SUSPECT_WINDOW_MS * 4 + 1;
  ok(long.begin("500", "M") === "outage", "…and only to its own edge");
  // A window read at each error, a caller's limit changing as it runs (consolidation's beside the sweep, SMD-3306 PR 6b-2's review pass 3).
  let readClock = 0;
  let windowNow = SUSPECT_WINDOW_MS;
  const read = new ProviderOutage(() => readClock, () => windowNow);
  read.begin("500", "R");
  read.end();
  windowNow = SUSPECT_WINDOW_MS * 4;
  readClock = SUSPECT_WINDOW_MS * 4;
  ok(read.begin("500", "R") === "thought", "a window read at the error holds a suspect past the window it had when the outage was made");
  read.begin("500", "S");
  read.end();
  windowNow = SUSPECT_WINDOW_MS;
  readClock += SUSPECT_WINDOW_MS + 1;
  ok(read.begin("500", "S") === "outage", "…and its shorter window, read at the next error, ends at its own edge");

  // The schedule carried across outages that come back at once (SMD-2679 PR 4a-2b): from where the last ended, inside the window and nothing settled since.
  let resumeClock = 0;
  const r = new ProviderOutage(() => resumeClock);
  ok(r.resumeFrom(0, 60_000) === 0, "no outage yet: the schedule starts at its first wait");
  r.begin("429");
  r.end(3, 5);
  resumeClock = 30_000;
  ok(r.resumeFrom(5, 60_000) === 3, "back inside the window with nothing settled since: the last outage's step");
  ok(r.resumeFrom(6, 60_000) === 0, "…a thought settled since (re-embedded, or recorded failed): the first wait again");
  resumeClock = 60_000;
  ok(r.resumeFrom(5, 60_000) === 0, "…past the window: the first wait again");
  const plain = new ProviderOutage(() => 0);
  plain.begin("503");
  plain.end();
  ok(plain.resumeFrom(-1, 60_000) === 0 && plain.resumeFrom(0, 60_000) === 0, "an end with no step and no count (extract's) never carries a schedule");

  // Isolated (SMD-2641, extract's and consolidate's): after an outage its suspects are retried one at a time, and one
  // that errs again alone is blamed only on a probe made at once — answered, its own; no answer, an outage it was
  // alone at, and at the third (ALONE_OUTAGES) its own.
  let isoClock = 0;
  const iso = new ProviderOutage(() => isoClock, SUSPECT_WINDOW_MS, true);
  ok(!iso.isolating(), "isolated: no outage yet, no pass to isolate");
  iso.begin("500", "A");
  iso.begin("500", "B");
  ok(!iso.isolating() && !iso.blames("A"), "…none while the outage lasts");
  iso.end();
  ok(iso.isolating() && iso.suspected === 2 && iso.blames("A") && iso.blames("B") && !iso.blames("C"), "once a probe answers, its two suspects are retried one at a time, each blamed only on a probe; another thought is not");
  ok(iso.blame("A", "500 alone", false) === "outage" && iso.reason === "500 alone" && iso.aloneAt("A") === 1 && !iso.isolating(), "a suspect alone, no answer: an outage it was alone at, its first, begun by the blame");
  iso.end();
  ok(iso.isolating() && iso.suspected === 2, "…the suspects kept for the next pass");
  iso.begin("503");
  iso.end();
  ok(iso.isolating() && iso.suspected === 2 && iso.aloneAt("A") === 1, "an outage begun while isolating — the provider holding calls back — keeps the suspects not yet retried, and their counts");
  ok(iso.begin("500", "N") === "outage" && iso.suspected === 3, "a thought no suspect erring alone begins an outage and is one, beside the others");
  iso.end();
  iso.settled("N");
  ok(iso.blame("A", "500", false) === "outage" && iso.aloneAt("A") === 2, "…the suspect's second outage alone");
  iso.end();
  ok(iso.blame("A", "500", false) === "alone" && iso.reason === null && iso.aloneAt("A") === 3, "its third: its own, no outage begun by the blame");
  ok(iso.blames("A"), "…and a suspect still until its record settles it: one the database kept from its record is retried alone again (review pass 1)");
  iso.settled("A");
  iso.begin("500");
  iso.end();
  ok(iso.isolating() && iso.suspected === 1, "the outage the worker begins after it keeps the other suspect");
  ok(iso.blame("B", "500", true) === "answered" && iso.isolating(), "a probe made at once answering: its own, a suspect until recorded");
  iso.settled("B");
  ok(!iso.isolating(), "every suspect settled: the isolation ends");
  ok(iso.begin("500", "C") === "outage", "…and a thought's error then begins an outage, never its own");
  iso.end();
  isoClock += SUSPECT_WINDOW_MS + 1;
  iso.begin("500", "D");
  ok(iso.suspected === 1 && !iso.blames("C"), "an outage begun past the window, unasked whether it isolates, drops the lapsed suspects: only its own is kept");
  iso.end();
  isoClock += SUSPECT_WINDOW_MS + 1;
  ok(!iso.isolating() && !iso.blames("D") && iso.suspected === 0, "past the window a suspect is retried as any other thought");
  iso.begin("500", "E");
  iso.end();
  iso.begin("500", "F");
  ok(iso.suspected === 2, "an outage begun while isolating keeps the last one's suspect beside its own");
  iso.end();
  // Whether the outage is a thought's doing (SMD-4254): the sleep scheduler leaves re-embed waiting out such a one, up
  // to a bound, and sets it down at any other.
  const by = new ProviderOutage(() => 0, SUSPECT_WINDOW_MS, true);
  by.begin("503");
  ok(!by.byThought, "a thought's doing (SMD-4254): not an outage begun by backpressure, no suspect made");
  by.begin("500", "A");
  ok(by.byThought, "…but once an error joins it that makes the thought in hand a suspect");
  by.end();
  ok(!by.byThought, "…and no outage is anyone's doing");
  by.begin("429");
  ok(!by.byThought && by.suspected === 1, "an outage begun while isolating that meets no suspect is not, though it keeps the last one's");
  by.end();
  ok(by.blame("A", "500 alone", false) === "outage" && by.byThought, "a suspect's outage alone is");
  by.end();
  by.blame("A", "500 alone", false);
  by.end();
  ok(by.blame("A", "500 alone", false) === "alone" && !by.byThought, "the third alone begins none by the blame");
  by.begin("500 alone", undefined, true);
  by.begin("503");
  ok(by.byThought && by.suspected === 1, "the outage the caller begins after it, its suspect blamed, is a thought's doing, joined by backpressure or not");
  by.settled("A");
  by.end();
  by.begin("503");
  ok(!by.byThought, "the next outage begins as no one's doing again");
  by.end();
  // A blame whose probe ends past the window is an outage as any thought's, its count begun again (review pass 1).
  ok(iso.blame("E", "500", false) === "outage" && iso.aloneAt("E") === 1, "E's first outage alone");
  iso.end();
  isoClock += SUSPECT_WINDOW_MS + 1;
  ok(iso.blame("E", "500", false) === "outage" && iso.aloneAt("E") === 0 && iso.suspected === 1, "past the window by the probe's end, the blame begins an outage as any thought's: its count begun again, the lapsed suspects gone");
  iso.end();
  // The suspects go back at the pool's front, so a thought claimed that is none of them means none is left there (review pass 1).
  iso.claimed("E");
  ok(iso.isolating() && iso.suspected === 1, "an isolated pass claiming a suspect goes on");
  iso.claimed("X1");
  ok(!iso.isolating() && iso.suspected === 0, "one claiming a thought no suspect ends the isolation: those left are behind the backlog, or elsewhere");

  // followClassify — whose a --follow re-embed worker's error is (SMD-2679 PR 4a-2b, review pass 4).
  const pg = (errno: string, code?: string) => Object.assign(new Error(`pg ${errno}`), { name: "PostgresError", errno, ...(code ? { code } : {}) });
  const http = (status: number, body = "") => new ProviderError(`Embeddings request to http://h/v1 failed: ${status} ${body}`, "http", status, body);
  const runtime = (code: string) => Object.assign(new TypeError("fetch failed"), { code });
  const cells: [unknown, string, string][] = [
    [pg("08006"), "db-wait", "a connection failure"],
    [pg("57P01"), "db-wait", "an administrator's shutdown"],
    [Object.assign(new Error("Connection closed"), { name: "PostgresError", code: "ERR_POSTGRES_CONNECTION_CLOSED" }), "db-wait", "Bun's connection closed"],
    [pg("42501"), "db-end", "a privilege revoked"],
    [pg("42883"), "db-end", "a function gone"],
    [pg("57014"), "db-end", "a statement past statement_timeout"],
    [pg("40P01"), "db-moment", "a deadlock"],
    [pg("40001"), "db-moment", "a serialisation retry"],
    [pg("55P03"), "db-moment", "a lock not available"],
    [pg("53200"), "db-moment", "out of memory"],
    [pg("25006"), "db-moment", "a read-only transaction"],
    [pg("25P02"), "db-moment", "an aborted transaction"],
    [pg("53100"), "db-moment", "a disk full"],
    [pg("0A000"), "db-end", "a feature the server lacks"],
    [pg("57P04"), "db-end", "the database dropped"],
    [pg("XX000"), "thought", "an internal error: recorded, not cycled"],
    [pg("P0001"), "thought", "a function's own guard"],
    [pg("OB002"), "thought", "an invariant the projector holds"],
    [pg("23503"), "thought", "a foreign key (a thought deleted under the write)"],
    [pg("22P02"), "thought", "the thought's data (invalid text)"],
    [pg("23505"), "thought", "a unique violation"],
    [pg("54000"), "thought", "a program limit the thought exceeds"],
    [http(429, "rate limited"), "backpressure", "a 429"],
    [http(503, "server busy"), "backpressure", "a 503"],
    [http(404, '{"error":{"message":"model \\"m\\" not found, try pulling it first"}}'), "backpressure", "the model not served"],
    [http(500), "maybe-poison", "a 500"],
    [http(502), "maybe-poison", "a 502"],
    [http(504), "maybe-poison", "a 504"],
    [http(408), "maybe-poison", "a 408"],
    [new ProviderError("Embeddings request to http://h/v1 timed out after 2 s", "timeout"), "maybe-poison", "a timeout"],
    [runtime("ECONNREFUSED"), "maybe-poison", "a connection refused"],
    [runtime("ENOTFOUND"), "maybe-poison", "a name not resolved"],
    [http(400, '{"error":{"message":"the input exceeds the model\'s context length"}}'), "thought", "a 400 about its length"],
    [http(413, "too large"), "thought", "a 413"],
    [new ProviderError("not sent: the egress gate refused it", "egress"), "thought", "the egress gate's refusal"],
    [http(400, '{"error":{"message":"rejected by the content filter"}}'), "probe-decides", "a 400 not about length"],
    [http(401, "invalid api key"), "probe-decides", "a 401"],
    [http(404, "404 page not found"), "probe-decides", "a 404 naming no model (a wrong base URL)"],
    [http(405), "probe-decides", "a 405"],
    [http(415), "probe-decides", "a 415"],
    [http(422, "unknown parameter dimensions"), "probe-decides", "a 422"],
    [new ProviderError("Embeddings response was not JSON", "body"), "probe-decides", "a body not of the shape"],
    [new Error("Embedding width mismatch: expected 1024, got 768"), "probe-decides", "a width mismatch"],
    [runtime("CERT_HAS_EXPIRED"), "probe-decides", "a runtime error the rules do not know (an expired certificate)"],
    [new TypeError("x is not a function"), "probe-decides", "a bare TypeError"],
    [undefined, "probe-decides", "nothing at all"],
  ];
  const wrong = cells.filter(([e, want]) => followClassify(e) !== want).map(([e, want, what]) => `${what}: ${followClassify(e)}, not ${want}`);
  ok(wrong.length === 0, `followClassify reads each of ${cells.length} errors as whose it is: the database's state, the provider's, the thought's, or the probe's to decide (${wrong.join("; ") || "every cell"})`);

  // The extraction and judge calls' own errors — an Error carrying the answer's status (entities.ts, consolidate.ts) — and a call's deadline, read as embed.ts's (SMD-3311).
  const own = (status: number, body = "") => Object.assign(new Error(`Extraction request to http://h/v1 failed: ${status} ${body}`), { status });
  const ownCells: [unknown, string, string][] = [
    [own(429, "too many requests"), "backpressure", "a 429"],
    [own(503, "busy"), "backpressure", "a 503"],
    [own(404, '{"error":"model \\"m\\" not found, try pulling it first"}'), "backpressure", "the model not served"],
    [own(408), "maybe-poison", "a 408"],
    [own(500), "maybe-poison", "a 500"],
    [own(400, '{"error":{"message":"the input exceeds the model\'s context length"}}'), "thought", "a 400 about its length"],
    [own(401, "invalid api key"), "probe-decides", "a 401"],
    [own(404, "404 page not found"), "probe-decides", "a 404 naming no model"],
    [new DOMException("The operation timed out.", "TimeoutError"), "maybe-poison", "a call's AbortSignal.timeout"],
    [new ProviderDown("the judge call timed out after 120 s, and a one-token call got no answer either"), "maybe-poison", "consolidate's ProviderDown"],
  ];
  const ownWrong = ownCells.filter(([e, want]) => followClassify(e) !== want).map(([e, want, what]) => `${what}: ${followClassify(e)}, not ${want}`);
  ok(ownWrong.length === 0, `followClassify reads the workers' own call errors as embed.ts's of the same status, and a deadline as a timeout (${ownWrong.join("; ") || `all ${ownCells.length}`})`);

  // A settled part's write refused for its data (SMD-4446 PR 2a, review pass 1): the pass throws its own error in
  // place of the database's, whose message can quote a statement. It keeps the name and the code, so it is the
  // thought's here as the first error was; a bare Error of the same words is the probe's to decide, which asked the
  // provider about a database's refusal.
  const partData = partWriteError(pg("22P02", "22P02"), "22P02");
  ok(followClassify(pg("22P02")) === "thought" && followClassify(partData) === "thought" && partData.message === "a settled part's write failed in the database (SQLSTATE 22P02)"
      && followClassify(new Error(partData.message)) === "probe-decides" && followClassify(partWriteError(new Error("not the database's"), "22P02")) === "probe-decides",
    `a part's write refused for its data is the thought's, as the database's own error was: the pass's error keeps the name and the code, and none of the first message (${followClassify(partData)})`);

  // fault — what a follower does with a provider error (SMD-2636 PR 3a), on followClassify's split: paused for, an
  // outage at once, the probe's to decide, the thought's, or the request's; and whether it makes a suspect.
  const extractFields = (e: unknown) => requestShapeRefused(e, EXTRACT_REQUEST_FIELDS);
  const faults: [unknown, { act: string; suspect: boolean }, string, Parameters<typeof fault>[1]?][] = [
    [own(408), { act: "pause", suspect: true }, "a 408: paused for, then an outage with a suspect — not the request's"],
    [own(408, "litellm.Timeout: Request timed out."), { act: "pause", suspect: true }, "a 408 whose words say \"timed out\" (a gateway's): the status outranks the words (SMD-3311 review pass 1)"],
    [own(504, "upstream request timed out"), { act: "pause", suspect: true }, "a 504 saying \"timed out\": the same"],
    [own(429, "Request timed out"), { act: "pause", suspect: false }, "a 429 saying \"timed out\": backpressure, no suspect (SMD-3311 review pass 2)"],
    [own(503, "upstream timed out"), { act: "pause", suspect: false }, "a 503 saying \"timed out\": the same"],
    [own(429), { act: "pause", suspect: false }, "a 429: paused for, no suspect"],
    [own(503), { act: "pause", suspect: false }, "a 503: the same"],
    [own(500), { act: "pause", suspect: true }, "a 500: paused for, a suspect"],
    [Object.assign(new Error("Extraction stream from http://h/v1 closed mid-answer: the socket closed after 80 characters with no finish_reason — not an answer"), { code: "ECONNRESET" }), { act: "pause", suspect: true }, "extract's stream cut, by its code: no connection, paused for"],
    [Object.assign(new TypeError("ECONNREFUSED: Unable to connect"), { code: "ECONNREFUSED" }), { act: "pause", suspect: true }, "a connection refused"],
    [own(404, 'model "m" not found'), { act: "outage", suspect: false }, "the model not served: an outage at once, no suspect"],
    [own(404, 'model "m" not found'), { act: "fatal", suspect: false }, "…and the request's when `missing` says so (extract's escalation model the start could not confirm)", { missing: () => "fatal" }],
    [new ProviderDown("the judge call timed out after 120 s, and a one-token call got no answer either"), { act: "outage", suspect: true }, "consolidate's ProviderDown: probed already, an outage"],
    [new DOMException("The operation timed out.", "TimeoutError"), { act: "probe", suspect: true }, "a call's deadline with no answer: the probe's to decide"],
    [new ProviderError("Embeddings request to http://h/v1 timed out after 2 s", "timeout"), { act: "probe", suspect: true }, "embed.ts's timeout: the same"],
    [own(400, "the tool call timed out"), { act: "probe", suspect: true }, "a 400 saying \"timed out\": an answer, the probe's to decide"],
    [own(401), { act: "probe", suspect: true }, "a 401: probed first, not every worker stopped unprobed (the maintainer's, 2026-11-05)"],
    [own(402), { act: "probe", suspect: true }, "a 402: the same"],
    [own(402, '{"error":{"message":"This request requires more credits, or fewer max_tokens. You requested up to 4096 tokens, but can only afford 120."}}'), { act: "fatal", suspect: true }, "a 402 saying the call asks more than the account affords: the request's, which the probe's one token is not (review pass 1)"],
    [new ProbeRefused("the judge call timed out after 120 s, and a one-token call was refused: 401"), { act: "fatal", suspect: true }, "consolidate's ProbeRefused: a deadline whose probe was refused, the request's (review pass 1)"],
    [own(403), { act: "probe", suspect: true }, "a 403: probed first, as a 401"],
    [own(404, "404 page not found"), { act: "probe", suspect: true }, "a 404 naming no model: the same"],
    [own(302), { act: "probe", suspect: true }, "a redirect, which no call follows: the same (the probe refuses one)"],
    [own(400, "content filtered"), { act: "probe", suspect: true }, "a 400 no rule reads: the probe's — answered, the thought's (a content filter)"],
    [own(400, "max_tokens is too large: 4096. This model supports at most 2048 completion tokens"), { act: "fatal", suspect: true }, "the answer budget refused: the request's shape, before followClassify reads its tokens as the thought's length", { requestFault: extractFields }],
    [own(400, "response_format json_schema is not supported"), { act: "fatal", suspect: true }, "response_format refused: the request's shape", { requestFault: extractFields }],
    [own(400, "the input is too long: 9000 tokens"), { act: "thought", suspect: true }, "the thought's length: the thought's, requestFault naming no field of it", { requestFault: extractFields }],
    [new ProviderError("not sent: the egress gate refused it", "egress"), { act: "thought", suspect: true }, "the egress gate's refusal: the thought's"],
    [Object.assign(new Error("duplicate key value"), { name: "PostgresError", errno: "23505" }), { act: "thought", suspect: true }, "a database error at write time: recorded failed, as before (PR 4 reads these)"],
  ];
  const faultWrong = faults.filter(([e, want, , o]) => { const f = fault(e, o); return f.act !== want.act || f.suspect !== want.suspect; }).map(([e, want, what, o]) => `${what}: ${JSON.stringify(fault(e, o))}, not ${JSON.stringify(want)}`);
  ok(faultWrong.length === 0, `fault reads ${faults.length} errors on followClassify's split: paused, an outage, the probe's, the thought's or the request's (${faultWrong.join("; ") || "every cell"})`);
  const probed = ([["up", "thought"], ["refused", "fatal"], ["out", "outage"], ["missing", "outage"]] as const).filter(([state, want]) => probedFault(state === "up" ? { state } : { state, why: "w" }) !== want);
  ok(probed.length === 0, `probedFault: answered the thought's, refused the request's, no answer or the model missing an outage (${probed.map(([s]) => s).join(", ") || "all four"})`);
  ok(requestShapeRefused(own(400, "reasoning_effort is not supported"), /reasoning_effort/) && !requestShapeRefused(own(422, "reasoning_effort is not supported"), /reasoning_effort/) && !requestShapeRefused(own(400, "bad words"), /reasoning_effort/)
    && requestShapeRefused(http(400, '{"error":"response_format unsupported"}'), /response_format/)
    && !requestShapeRefused(own(400, '{"error":{"message":"invalid input","param":"messages"},"input":"a note on response_format"}'), /response_format/)
    && requestShapeRefused(own(400, '{"error":{"message":"unsupported parameter","param":"response_format"}}'), /response_format/)
    && requestShapeRefused(own(400, '{"error":{"message":"Provider returned error","code":400,"metadata":{"raw":"reasoning_effort is not supported"}}}'), /reasoning_effort/),
    "requestShapeRefused: a 400 naming a field in the provider's own error words — its message, its param, a gateway's upstream words — not an echo of the request's input, and no other status (review passes 1 and 2)");
  // Each field of each worker's list, and the answer budget not the judge's (review pass 1, mutant: one field each held).
  const fieldWrong = [
    ...["max_tokens", "max_completion_tokens", "completion tokens", "response_format", "reasoning_effort", "frequency_penalty"].map((f) => [f, EXTRACT_REQUEST_FIELDS, true] as const),
    ...["response_format", "reasoning_effort"].map((f) => [f, JUDGE_REQUEST_FIELDS, true] as const),
    ...["max_tokens", "max_completion_tokens", "frequency_penalty"].map((f) => [f, JUDGE_REQUEST_FIELDS, false] as const),
  ].filter(([f, fields, want]) => requestShapeRefused(own(400, `{"error":{"message":"${f} is not supported"}}`), fields) !== want).map(([f, fields]) => `${f} in ${fields === EXTRACT_REQUEST_FIELDS ? "extract's" : "the judge's"}`);
  ok(fieldWrong.length === 0, `each worker's request fields: extract's six, the judge's two and not the answer budget (${fieldWrong.join(", ") || "all eleven"})`);

  // A stop ends a probe in flight, as "out" (review pass 1).
  const hang = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
  try {
    const stop = new AbortController();
    const t0 = Date.now();
    setTimeout(() => stop.abort(), 100);
    const stopped = await probeChat({ base: `http://127.0.0.1:${hang.port}/v1`, headers: {} }, "m", 10_000, stop.signal);
    ok(stopped.state === "out" && stopped.unanswered === undefined && Date.now() - t0 < 2000, `a stop ends a probe in flight at once, as out, not unanswered (${JSON.stringify(stopped)} after ${Date.now() - t0} ms)`);
  } finally {
    hang.stop(true);
  }
}

// ---------------------------------------------------------------------------
// Review pass 3: model names compared whole, the escalation model's existence
// read from GET /models without loading it, and an unreadable 404 out.
// ---------------------------------------------------------------------------
{
  const ollama404 = (name: string) => Object.assign(new Error(`Extraction request to http://h/v1 failed: 404 {"error":{"message":"model \\"${name}\\" not found, try pulling it first"}}`), { status: 404 });
  ok(missingModelIs(ollama404("qwen3:32b"), "qwen3:32b") && !missingModelIs(ollama404("qwen3:32b"), "qwen3"),
    "a 404 for qwen3:32b names qwen3:32b, not qwen3 — compared whole, not as a substring");
  ok(missingModelIs(ollama404("qwen3:latest"), "qwen3") && missingModelIs(ollama404("qwen3"), "qwen3:latest"), "Ollama's implied :latest tag is the same model");
  ok(missingModelIs(Object.assign(new Error("Judge request to http://h/v1 failed: 404 {\"error\":{\"message\":\"The model `gpt-x` does not exist or you do not have access to it.\",\"code\":\"model_not_found\"}}"), { status: 404 }), "gpt-x"),
    "OpenAI's backticked name is read too");
  ok(sameModel("a", "a") && sameModel("a", "a:latest") && !sameModel("a", "a:7b") && !sameModel("a:7b", "a:14b"), "sameModel: equal, or the :latest tag, nothing else");

  let listing: () => Response = () => Response.json({ object: "list", data: [{ id: "stub-meta" }, { id: "big:latest" }] });
  let chats = 0;
  const lister = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) { if (req.method !== "GET") chats++; return listing(); } });
  const at = { base: `http://127.0.0.1:${lister.port}/v1`, headers: {} };
  try {
    ok((await modelListed(at, "big", "stub-meta", 2000)) === "listed" && (await modelListed(at, "absent", "stub-meta", 2000)) === "unlisted" && chats === 0,
      "GET /models: a listed model (its :latest tag implied) is listed, another unlisted, and no model was called");
    // Review pass 4: unlisted only where the list names models as chat does.
    ok((await modelListed(at, "absent", "gemini-2.0-flash", 2000)) === "unknown",
      "a list that does not name the model chat just answered for (Gemini's models/<name>, llama-server's one alias) proves nothing: unknown");
    ok((await modelListed(at, "big:32b", "stub-meta", 2000)) === "unknown",
      "a model sharing a listed id's base (an Ollama tag not pulled, an OpenRouter :nitro variant) is unknown, not refused");
    listing = () => new Response("404 page not found", { status: 404 });
    ok((await modelListed(at, "absent", "stub-meta", 2000)) === "unknown", "a provider with no /models is unknown, refusing nothing");
    listing = () => Response.json({ models: ["absent"] });
    ok((await modelListed(at, "absent", "stub-meta", 2000)) === "unknown", "a list of another shape is unknown");
    listing = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"error":')); } }), { status: 404 });
    const unread = await probeChat(at, "m", 500);
    ok(unread.state === "out" && unread.unanswered === true, `a 404 whose body never arrives is out, unanswered, not refused (${JSON.stringify(unread)})`);
  } finally {
    lister.stop(true);
  }
}

// A follower's waits (SMD-2636): one copy of the start's probe and wait, the database wait, the pass it does not end, and the leases returned later.
{
  const lines: string[] = [];
  const writer = { out: (l: string) => lines.push(`out ${l}`), err: (l: string) => lines.push(`err ${l}`) };
  const instant = async () => {};
  const wake = new AbortController().signal;
  /** A clock the injected sleep advances, in place of Date.now while a cell runs, so the seconds a line says are the schedule's own. */
  let clock = 0;
  const ticking = async (ms: number) => { clock += ms; };
  const onTheClock = async <T>(run: () => Promise<T>): Promise<T> => {
    const realNow = Date.now;
    clock = 1_000_000;
    Date.now = () => clock;
    try {
      return await run();
    } finally {
      Date.now = realNow;
    }
  };
  /** Probes answered in order; asked past the script it answers refused and says so, so a helper that probes too often ends and is reported by name, not looped (review passes 4 and 5). */
  const overran: string[] = [];
  const scripted = (states: Probe[], cell: string) => async (): Promise<Probe> => {
    const next = states.shift();
    if (next) return next;
    // Once refused, so a wait that settles on it ends and the last cell names it; again thrown, naming the cell, so
    // a wait that would probe on for ever ends the suite instead of looping (review pass 5).
    if (overran.includes(cell)) throw new Error(`probed past the script, again: ${cell}`);
    overran.push(cell);
    return { state: "refused", why: "probed past the script" };
  };
  const refuseMissing = async (p: Probe) => (p.state === "missing" ? { kind: "model" as const, line: "unserved" } : null);

  // probeAtStart: a refusal only of a probe that answered; no answer is the start's wait, not its refusal.
  ok("refused" in (await probeAtStart({ probe: scripted([{ state: "missing", why: "404" }], "probeAtStart's unserved"), refusal: refuseMissing })), "probeAtStart: a model unserved at the first probe is refused");
  let refusalsAsked = 0;
  const outFirst = await probeAtStart({ probe: scripted([{ state: "out", why: "ECONNREFUSED" }], "probeAtStart's no answer"), refusal: async () => { refusalsAsked++; return { kind: "provider", line: "never asked" }; } });
  ok("out" in outFirst && outFirst.out === "ECONNREFUSED" && refusalsAsked === 0, `probeAtStart: no answer refuses nothing and asks no refusal — extract's is a GET /models to a provider that is down (review pass 4) — its why kept for the wait (${JSON.stringify(outFirst)}, ${refusalsAsked} asked)`);
  const startStop = new AbortController().signal;
  const signalsSeen: (AbortSignal | undefined)[] = [];
  await probeAtStart({ probe: async (w) => { signalsSeen.push(w); return { state: "up" }; }, refusal: async (_p, w) => { signalsSeen.push(w); return null; }, wake: startStop });
  ok(signalsSeen.length === 2 && signalsSeen.every((w) => w === startStop), "probeAtStart: the caller's stop reaches the probe and the refusal (review pass 4)");
  const upFirst = await probeAtStart({ probe: scripted([{ state: "up" }], "probeAtStart's answer"), refusal: refuseMissing });
  ok("out" in upFirst && upFirst.out === null, "probeAtStart: an answer through its refusals is no wait");

  // waitAtStart: said, the stamper's startWait on then off, probed until anything but out, held to the refusals.
  const stamps: boolean[] = [];
  lines.length = 0;
  const startStates: Probe[] = [{ state: "out", why: "503" }, { state: "up" }];
  const waitSignals: AbortSignal[] = [];
  const nextStart = scripted(startStates, "waitAtStart's out then up");
  const up = await onTheClock(() => waitAtStart({ who: "the provider", why: "503 busy", meanwhile: "claims nothing until it does; it calls m at b for one token", probe: (w) => { waitSignals.push(w); return nextStart(); }, refusal: (p, w) => { waitSignals.push(w); return refuseMissing(p); }, wake, writer, stamper: { startWait: async (on) => { stamps.push(on); } }, sleep: ticking }));
  // Both probes asked: an out probe is waited past, not taken for the answer (review pass 3).
  ok(up === "up" && startStates.length === 0 && waitSignals.length === 3 && waitSignals.every((w) => w === wake) && stamps.join() === "true,false" && /^err {3}the provider is not answering at start \(503 busy\) — the follower claims nothing until it does; it calls m at b for one token after 5 s and then twice as long each time, up to 5 min$/.test(lines[0] ?? "") && /^out {3}the provider answers after 15 s$/.test(lines[1] ?? ""),
    `waitAtStart: said, stamped through, and the answer said (${up}; ${stamps}; ${lines.join(" | ").slice(0, 300)})`);
  stamps.length = 0;
  let thrownThrough = "";
  let probeThrows = 0;
  await waitAtStart({ who: "the provider", why: "x", meanwhile: "m", probe: async () => { if (probeThrows++ === 0) throw new Error("the probe threw"); return { state: "up" }; }, refusal: refuseMissing, wake, writer, stamper: { startWait: async (on) => { stamps.push(on); } }, sleep: instant }).catch((e: Error) => { thrownThrough = e.message; });
  ok(thrownThrough === "the probe threw" && probeThrows === 1 && stamps.join() === "true,false", `waitAtStart: a probe that throws still turns the stamp off, its error thrown, not waited past (review passes 5 and 6; ${stamps}, ${probeThrows} probe(s))`);
  lines.length = 0;
  await waitAtStart({ who: "the provider", why: `${"w".repeat(250)}TAIL`, meanwhile: "m", probe: scripted([{ state: "up" }], "the long why"), refusal: refuseMissing, wake, writer, sleep: instant });
  ok(lines[0]?.includes(`(${"w".repeat(200)}) — `) === true && !lines[0]?.includes("TAIL"), "waitAtStart: the first probe's why cut at 200 characters in the line (review pass 5)");
  lines.length = 0;
  const unserved = await waitAtStart({ who: "the provider", why: "x", meanwhile: "m", probe: scripted([{ state: "missing", why: "404" }], "waitAtStart's unserved"), refusal: refuseMissing, wake, writer, sleep: instant });
  ok(unserved !== null && unserved !== "up" && unserved.refused.kind === "model", "waitAtStart: what answers is held to the start's refusals");
  ok(!lines.some((l) => / answers after /.test(l)), "waitAtStart: a refused answer is not said to answer — the refusal is checked first (review pass 1)");
  const stop = new AbortController();
  stop.abort();
  stamps.length = 0;
  ok((await waitAtStart({ who: "the provider", why: "x", meanwhile: "m", probe: scripted([{ state: "out", why: "x" }], "waitAtStart's stop"), refusal: refuseMissing, wake: stop.signal, writer, stamper: { startWait: async (on) => { stamps.push(on); } }, sleep: instant })) === null && stamps.join() === "true,false",
    `waitAtStart: a stop ends the wait, null, and the stamper's startWait is turned off still (review pass 1; ${stamps})`);

  // waitForDatabase and followedPass: the outage said and waited out, the pass run again at once; anything else thrown.
  const pgDown = () => Object.assign(new Error("Connection closed\nsecond line"), { name: "PostgresError", code: "ERR_POSTGRES_CONNECTION_CLOSED" });
  lines.length = 0;
  let checks = 0;
  ok((await onTheClock(() => waitForDatabase(pgDown(), { check: async () => { if (checks++ === 0) throw pgDown(); }, wake, writer, sleep: ticking, firstLine: true }))) && checks === 2
    && /^err {3}the database is not answering \(Connection closed\) — the follower waits for it, checking after 5 s and then twice as long each time, up to 5 min$/.test(lines[0] ?? "") && /^out {3}the database answers again after 15 s; polling resumes$/.test(lines[1] ?? ""),
    `waitForDatabase: said with the error's first line, checked until it answers, said again (${checks} checks; ${lines.join(" | ").slice(0, 200)})`);
  lines.length = 0;
  await waitForDatabase(pgDown(), { check: async () => {}, wake, writer, sleep: instant });
  ok(/^err {3}the database is not answering \(Connection closed\nsecond line\) — /.test(lines[0] ?? ""), "waitForDatabase: without firstLine the whole message, as extract and consolidate say it (review pass 1)");
  lines.length = 0;
  ok((await waitForDatabase(pgDown(), { check: async () => {}, wake: stop.signal, writer, sleep: instant })) === false && !lines.some((l) => / answers again/.test(l)),
    "waitForDatabase: a stop ends the wait, false, nothing said to answer (review pass 3)");
  let authChecks = 0;
  let authThrew = "";
  await waitForDatabase(pgDown(), { check: async () => { if (authChecks++ === 0) throw Object.assign(new Error("password authentication failed"), { name: "PostgresError", errno: "28P01" }); }, wake, writer, sleep: instant })
    .catch((e: { errno?: string }) => { authThrew = e.errno ?? ""; });
  ok(authThrew === "28P01" && authChecks === 1, `waitForDatabase: a check the database refuses otherwise — a password changed while it was down — is thrown, not waited on (review pass 4; ${authThrew}, ${authChecks} check(s))`);
  let afterThrows = 0;
  let afterPasses = 0;
  const throughAfter = await followedPass({ pass: async () => { afterPasses++; return 7; }, afterPass: async () => { if (afterThrows++ === 0) throw pgDown(); }, follow: true, check: async () => {}, wake, writer, sleep: instant });
  ok(throughAfter === 7 && afterThrows === 2 && afterPasses === 2, `followedPass: the database going away during the provider wait after a pass is waited out too, the pass run again (review passes 1 and 3; ${throughAfter}, ${afterThrows} waits, ${afterPasses} passes)`);
  let passes = 0;
  let afters = 0;
  const twice = await followedPass({ pass: async () => { if (passes++ === 0) throw pgDown(); return passes; }, afterPass: async () => { afters++; }, follow: true, check: async () => {}, wake, writer, sleep: instant });
  ok(twice === 2 && afters === 1, `followedPass: a database outage waited out, the pass run again, its counts returned, the wait for the provider after it (${twice}, ${afters} after)`);
  let threw = "";
  let otherPasses = 0;
  await followedPass({ pass: async () => { if (otherPasses++ === 0) throw new Error("a writer threw"); return 1; }, afterPass: async () => {}, follow: true, check: async () => {}, wake, writer, sleep: instant }).catch((e: Error) => { threw = e.message; });
  ok(threw === "a writer threw" && otherPasses === 1, `followedPass: any other error ends the run (review pass 4: its pass throws once too; ${otherPasses} pass(es))`);
  threw = "";
  // Passes that throw once, so a broken helper returns and is reported here rather than looping (review pass 3).
  let oneShotPasses = 0;
  await followedPass({ pass: async () => { if (oneShotPasses++ === 0) throw pgDown(); return 1; }, afterPass: async () => {}, follow: false, check: async () => {}, wake, writer, sleep: instant }).catch((e: Error) => { threw = e.name; });
  ok(threw === "PostgresError" && oneShotPasses === 1, `followedPass: without --follow a database outage ends the run (${threw}, ${oneShotPasses} pass(es))`);
  let stoppedPasses = 0;
  ok((await followedPass({ pass: async () => { if (stoppedPasses++ === 0) throw pgDown(); return 1; }, afterPass: async () => {}, follow: true, check: async () => {}, wake: stop.signal, writer, sleep: instant })) === null && stoppedPasses === 1,
    `followedPass: a stop during the wait is null, the counts unread (${stoppedPasses} pass(es))`);

  // Unreturned: returned in turn before a pass (the first refused throws), quietly before a gate, all at once at the end.
  const released: string[] = [];
  let refuse = new Set<string>();
  const leases = new Unreturned(async (w) => { if (refuse.has(w)) throw new Error(`refused ${w}`); released.push(w); });
  leases.add("w1");
  leases.add("w2");
  refuse = new Set(["w2"]);
  let returnThrew = false;
  await leases.returnAll().catch(() => { returnThrew = true; });
  ok(returnThrew && released.join() === "w1" && leases.size === 1, `Unreturned.returnAll: each in turn, the first refused thrown, it kept (${released}; ${leases.size} kept)`);
  leases.add("w3");
  await leases.returnWhileAnswered();
  ok(released.join() === "w1" && leases.size === 2, "Unreturned.returnWhileAnswered: a refusal ends the returns quietly, the rest kept");
  // One answered before the refusal, one after it: returned, then the returns end — not a no-op, nor past the refusal (review pass 1).
  const gated: string[] = [];
  const beforeGate = new Unreturned(async (w) => { if (w === "g2") throw new Error("refused g2"); gated.push(w); });
  for (const w of ["g1", "g2", "g3"]) beforeGate.add(w);
  await beforeGate.returnWhileAnswered();
  ok(gated.join() === "g1" && beforeGate.size === 2, `Unreturned.returnWhileAnswered: the one before the refusal returned, the refused and the one after kept (${gated}; ${beforeGate.size} kept)`);
  lines.length = 0;
  await leases.returnAtEnd(30, writer);
  ok(released.join() === "w1,w3" && /^err {3}1 worker\(s\)' leases could not be returned as the run ended; they expire within 30 s$/.test(lines[0] ?? ""), `Unreturned.returnAtEnd: all at once, one line for those that could not go (${released}; ${lines[0]})`);
  lines.length = 0;
  let inFlight = 0;
  let peak = 0;
  const twoRefused = new Unreturned(async () => { inFlight++; peak = Math.max(peak, inFlight); await Promise.resolve(); inFlight--; throw new Error("refused"); });
  twoRefused.add("r1");
  twoRefused.add("r2");
  await twoRefused.returnAtEnd(45, writer);
  ok(peak === 2 && /^err {3}2 worker\(s\)' leases could not be returned as the run ended; they expire within 45 s$/.test(lines[0] ?? ""), `Unreturned.returnAtEnd: all at once, each refusal counted (review pass 5; ${peak} in flight; ${lines[0]})`);
  lines.length = 0;
  const allBack = new Unreturned(async () => {});
  allBack.add("a1");
  await allBack.returnAtEnd(45, writer);
  ok(lines.length === 0, `Unreturned.returnAtEnd: nothing said when every lease went back (review pass 4; ${lines.join(" | ")})`);
  // waitOutProvider (SMD-2636 PR 2): one outage wait, on re-embed's rules — said, stamped, the schedule carried when
  // the outage comes back within the window with nothing settled, an answer ending the outage at its step, a refusal
  // the request's, a stop null.
  {
    const providerStamps: boolean[] = [];
    const stamper = { providerWait: async (on: boolean) => { providerStamps.push(on); } };
    let settledNow = 0;
    const base = { who: "the provider", calls: "m at b for one token", settled: () => settledNow, pollS: 0, pausesBefore: true, wake, writer, stamper, sleep: ticking };
    const o = new ProviderOutage(() => clock);
    o.begin("503 busy", "t1");
    lines.length = 0;
    const first = await onTheClock(() => waitOutProvider({ ...base, outage: o, probe: scripted([{ state: "out", why: "503" }, { state: "up" }], "waitOutProvider's first") }));
    ok(first === "answered" && o.reason === null && providerStamps.join() === "true,false"
      && /^err {3}the provider is not answering \(503 busy\) — unfinished thoughts are back in the pool, recorded nothing; the follower calls m at b for one token after 5 s and then twice as long each time, up to 5 min$/.test(lines[0] ?? "")
      && /^out {3}the provider answers again after 15 s; polling resumes$/.test(lines[1] ?? ""),
      `waitOutProvider: said, stamped, probed until it answers, the outage ended, said again (${first}; ${providerStamps}; ${lines.join(" | ").slice(0, 300)})`);
    // Back at once, nothing settled: the schedule goes on from the last outage's step, said so. Another thought's
    // error begins it: t1's own again, right after the answer, is the thought's, not an outage.
    o.begin("429 limited", "t3");
    lines.length = 0;
    const carried = await onTheClock(() => waitOutProvider({ ...base, outage: o, probe: scripted([{ state: "up" }], "waitOutProvider's carried") }));
    ok(carried === "answered" && /^err {3}the provider is not answering \(429 limited\) — .* for one token after 20 s and then twice as long each time, up to 5 min \(back within a minute and a poll of its last answer, its pauses aside, nothing got past it since, so the last wait's schedule goes on\)$/.test(lines[0] ?? "")
      && /^out {3}the provider answers again after 20 s; polling resumes$/.test(lines[1] ?? ""),
      `waitOutProvider: an outage back within the window, nothing settled, carries the last schedule on, said and slept (${lines.join(" | ").slice(-200)})`);
    // A third, nothing settled still: on from the carried wait's step, not the first one's (review pass 1, mutant).
    o.begin("429 limited", "t6");
    lines.length = 0;
    await onTheClock(() => waitOutProvider({ ...base, outage: o, probe: scripted([{ state: "up" }], "waitOutProvider's third") }));
    ok(/for one token after 40 s and then .*so the last wait's schedule goes on\)$/.test(lines[0] ?? "") && /^out {3}the provider answers again after 40 s; polling resumes$/.test(lines[1] ?? ""),
      `waitOutProvider: a third outage goes on from the carried wait's step (${lines.join(" | ").slice(-200)})`);
    // A thought settled since: the first wait again, no carry said.
    settledNow = 1;
    o.begin("429 limited", "t4");
    lines.length = 0;
    await onTheClock(() => waitOutProvider({ ...base, outage: o, probe: scripted([{ state: "up" }], "waitOutProvider's settled") }));
    ok(/for one token after 5 s and then twice as long each time, up to 5 min$/.test(lines[0] ?? ""), `waitOutProvider: a thought settled since starts the schedule over (${lines[0]})`);
    o.begin("429 limited", "t7");
    lines.length = 0;
    await onTheClock(() => waitOutProvider({ ...base, outage: o, probe: scripted([{ state: "up" }], "waitOutProvider's settled, then unmoved") }));
    ok(/for one token after 10 s and then .*so the last wait's schedule goes on\)$/.test(lines[0] ?? ""),
      `waitOutProvider: the answer records the settled count, so the next outage with it unmoved carries (review pass 1, mutant; ${lines[0]})`);
    // A refusal at the end of the wait is the request's: said, returned, the outage left standing.
    o.begin("503 busy", "t5");
    lines.length = 0;
    providerStamps.length = 0;
    const refused = await onTheClock(() => waitOutProvider({ ...base, who: "the judge", outage: o, probe: scripted([{ state: "refused", why: "401 invalid api key" }], "waitOutProvider's refused") }));
    ok(refused !== null && refused !== "answered" && refused.refused === "401 invalid api key" && refused.tier === undefined && o.reason !== null && providerStamps.join() === "true,false"
      && /^err {3}the judge answers now, refusing the request itself \(401 invalid api key\) — the follower stops; nothing is marked failed$/.test(lines[1] ?? ""),
      `waitOutProvider: a refusal is the request's, said, the follower to stop (${JSON.stringify(refused)}; ${lines[1]})`);
    // The decision tier's probe refused: said in the tier's name, not the caller's (review pass 3), and returned so, for
    // the caller's remedy to name the tier (review pass 1).
    lines.length = 0;
    const byTier = await onTheClock(() => waitOutProvider({ ...base, who: "the judge", outage: o, probe: scripted([{ state: "refused", why: "not an ob1-jev/1 tier", tier: true }], "waitOutProvider's tier refused") }));
    ok(byTier !== null && byTier !== "answered" && byTier.tier === true && byTier.refused === "not an ob1-jev/1 tier"
      && /^err {3}the decision tier answers now, refusing the request itself \(not an ob1-jev\/1 tier\)/.test(lines[1] ?? ""),
      `waitOutProvider: a refusal the tier's probe met says so, in the tier's name (${JSON.stringify(byTier)}; ${lines[1]})`);
    // The count recorded at the answer, not at the wait's start: work another worker settled while it waited moves it,
    // and the next outage with it unmoved since carries (review pass 4, mutant).
    {
      const a = new ProviderOutage(() => clock);
      let n = 0;
      a.begin("429 limited");
      await onTheClock(() => waitOutProvider({ ...base, settled: () => n, outage: a, probe: async () => { n = 5; return { state: "up" }; } }));
      a.begin("429 limited");
      lines.length = 0;
      await onTheClock(() => waitOutProvider({ ...base, settled: () => n, outage: a, probe: scripted([{ state: "up" }], "waitOutProvider's count at the answer") }));
      ok(/for one token after 10 s and then .*so the last wait's schedule goes on\)$/.test(lines[0] ?? ""),
        `waitOutProvider: the count is recorded at the answer, so work settled during the wait does not start the next one over (${lines[0]})`);
    }
    // A probe finding the model missing is still the outage: waited past, not an answer; the lines in the caller's
    // words (review pass 1, mutant: re-embed's "embedding provider" unheld).
    {
      const m = new ProviderOutage(() => clock);
      m.begin("model loading");
      lines.length = 0;
      const back = await onTheClock(() => waitOutProvider({ ...base, who: "the embedding provider", settled: () => 0, outage: m, probe: scripted([{ state: "missing", why: "404 model not found" }, { state: "up" }], "waitOutProvider's missing") }));
      ok(back === "answered" && /^err {3}the embedding provider is not answering \(model loading\)/.test(lines[0] ?? "") && /^out {3}the embedding provider answers again after 15 s; polling resumes$/.test(lines[1] ?? ""),
        `waitOutProvider: a missing model is waited past, the lines in the caller's words (${back}; ${lines.join(" | ").slice(0, 240)})`);
    }
    // At the cap the line says the probe's interval, not a doubling (review pass 1, mutant): a carry from step 6.
    {
      const c = new ProviderOutage(() => clock);
      lines.length = 0;
      await onTheClock(async () => {
        c.end(6, 0);
        c.begin("429 limited");
        return waitOutProvider({ ...base, settled: () => 0, outage: c, probe: scripted([{ state: "up" }], "waitOutProvider's cap") });
      });
      ok(/for one token every 5 min \(back within a minute and a poll of its last answer, its pauses aside/.test(lines[0] ?? ""), `waitOutProvider: a carry at the cap says every 5 min (${lines[0]})`);
      // A step short of it, still the doubling (review pass 5, mutant: the wording a step early).
      const d = new ProviderOutage(() => clock);
      lines.length = 0;
      await onTheClock(async () => {
        d.end(5, 0);
        d.begin("429 limited");
        return waitOutProvider({ ...base, settled: () => 0, outage: d, probe: scripted([{ state: "up" }], "waitOutProvider's step short of the cap") });
      });
      ok(/for one token after 160 s and then twice as long each time, up to 5 min \(back within/.test(lines[0] ?? ""), `waitOutProvider: a carry a step short of the cap says its 160 s (${lines[0]})`);
    }
    // The sleep scheduler's fixed probe on a thought's outage (SMD-4254, review pass 1): an isolation's three waits at
    // the shipped schedule and re-embed's 15 s poll, the provider back 50 s after each crash, nothing settled between
    // them. With fixedProbeMs each is probed every 5 s from its own start, nothing carried, so each ends 50 s on; the
    // schedule carried across them ran 75 s, then 80 s, then 160 s, past the scheduler's 120 s bound.
    {
      const iso = new ProviderOutage(() => clock, SUSPECT_WINDOW_MS, true);
      let downUntil = 0;
      const sleeps: number[][] = [];
      const waits: number[] = [];
      const said: string[] = [];
      const crashedWait = async (crash: () => unknown) => {
        crash();
        downUntil = clock + 50_000;
        const from = clock, slept: number[] = [];
        lines.length = 0;
        const back = await waitOutProvider({ ...base, who: "the embedding provider", calls: "e at b", pausesBefore: false, pollS: 15, settled: () => 0, outage: iso,
          probe: async () => (clock >= downUntil ? { state: "up" } : { state: "out", why: "500 crashed" }), sleep: async (ms) => { slept.push(ms); clock += ms; }, fixedProbeMs: 5_000 });
        waits.push(clock - from);
        sleeps.push(slept);
        said.push(lines[0] ?? "");
        clock += 500;
        return back;
      };
      const backs = await onTheClock(async () => [
        await crashedWait(() => iso.begin("500 crashed", "P")),
        await crashedWait(() => iso.blame("P", "500 crashed", false)),
        await crashedWait(() => iso.blame("P", "500 crashed", false)),
      ]);
      ok(backs.every((b) => b === "answered") && waits.every((w) => w === 50_000) && sleeps.every((s) => s.length === 10 && s.every((ms) => ms === 5_000))
          && said.every((l) => /the follower calls e at b every 5 s, an outage that made a thought a suspect$/.test(l)),
        `waitOutProvider: a thought's outage under a fixed interval probes every 5 s from each wait's start, nothing carried — an isolation's three waits each 50 s on a provider back 50 s after each crash (${waits.map((w) => w / 1000).join(", ")} s; probes after ${sleeps.map((s) => s.map((ms) => ms / 1000).join("+")).join(" | ")}; ${said.map((l) => l.slice(-80)).join(" | ")})`);
      // An outage no thought's doing — backpressure, no suspect — keeps the doubling and its carry, the interval passed.
      const busy = new ProviderOutage(() => clock, SUSPECT_WINDOW_MS, true);
      const busyLines = await onTheClock(async () => {
        const got: string[] = [];
        for (let i = 0; i < 2; i++) {
          busy.begin("503 busy");
          downUntil = clock + 15_000;
          lines.length = 0;
          await waitOutProvider({ ...base, who: "the embedding provider", calls: "e at b", pausesBefore: false, pollS: 15, settled: () => 0, outage: busy, fixedProbeMs: 5_000,
            probe: async () => (clock >= downUntil ? { state: "up" } : { state: "out", why: "503 busy" }), sleep: async (ms) => { clock += ms; } });
          got.push(lines[0] ?? "");
        }
        return got;
      });
      ok(/calls e at b after 5 s and then twice as long each time, up to 5 min$/.test(busyLines[0]) && /calls e at b after 20 s and then twice as long each time, up to 5 min \(back within a minute and a poll of its last answer, no thought settled since, so the last wait's schedule goes on\)$/.test(busyLines[1]),
        `waitOutProvider: an outage that is no thought's doing keeps the doubling and carries it, a fixed interval passed or not (${busyLines.map((l) => l.slice(-140)).join(" | ")})`);
      // Nothing carried into a fixed wait, nor out of one: a backpressure wait answered at its third probe, then a
      // thought's fixed wait (no carried note), then backpressure again, all within the window, nothing settled
      // between — the last begins at the schedule's first step, the fixed wait having ended at step 0.
      const mix = new ProviderOutage(() => clock, SUSPECT_WINDOW_MS, true);
      const mixLines = await onTheClock(async () => {
        const got: string[] = [];
        for (const begin of [() => mix.begin("503 busy"), () => mix.begin("500 crashed", "Q"), () => mix.begin("503 busy")]) {
          begin();
          downUntil = clock + 30_000;
          lines.length = 0;
          await waitOutProvider({ ...base, who: "the embedding provider", calls: "e at b", pausesBefore: false, pollS: 15, settled: () => 0, outage: mix, fixedProbeMs: 5_000,
            probe: async () => (clock >= downUntil ? { state: "up" } : { state: "out", why: "down" }), sleep: async (ms) => { clock += ms; } });
          got.push(lines[0] ?? "");
          clock += 500;
        }
        return got;
      });
      ok(/calls e at b every 5 s, an outage that made a thought a suspect$/.test(mixLines[1]) && /calls e at b after 5 s and then twice as long each time, up to 5 min$/.test(mixLines[2]),
        `waitOutProvider: nothing carried into a thought's fixed wait, nor from it to the next (${mixLines.map((l) => l.slice(-140)).join(" | ")})`);
    }
    // The window's edges: a minute, the poll and — a follower that pauses before an outage — the pauses, read as it
    // runs; strictly within. Each on an outage of its own whose last answer was at step 1, nothing settled since.
    const pausesMs = TRANSIENT_PAUSES_MS.reduce((a, b) => a + b, 0);
    const carriesAfter = async (afterMs: number, pausesBefore: boolean): Promise<string> => {
      const e = new ProviderOutage(() => clock);
      lines.length = 0;
      await onTheClock(async () => {
        e.end(1, 0);
        clock += afterMs;
        e.begin("429 limited");
        return waitOutProvider({ ...base, settled: () => 0, pollS: 5, pausesBefore, outage: e, probe: scripted([{ state: "up" }], `waitOutProvider's edge at ${afterMs} ms`) });
      });
      return lines[0] ?? "";
    };
    const edges = [await carriesAfter(65_000 + pausesMs - 1, true), await carriesAfter(65_000 + pausesMs, true), await carriesAfter(64_999, false), await carriesAfter(65_000, false)];
    ok(/for one token after 10 s and then .*of its last answer, its pauses aside/.test(edges[0]) && /for one token after 5 s and then twice as long each time, up to 5 min$/.test(edges[1])
      && /for one token after 10 s and then twice as long each time, up to 5 min \(back within a minute and a poll of its last answer, no thought settled since, so the last wait's schedule goes on\)$/.test(edges[2]) && /for one token after 5 s and then twice as long each time, up to 5 min$/.test(edges[3]),
      `waitOutProvider: the carry's window is a minute and the poll, and the pauses for a follower that spends them first, strictly within (${edges.map((l) => l.slice(-110)).join(" | ")})`);
    // A stop ends the wait: null, the stamp off.
    providerStamps.length = 0;
    ok((await waitOutProvider({ ...base, outage: o, probe: scripted([{ state: "out", why: "x" }], "waitOutProvider's stop"), wake: stop.signal, sleep: instant })) === null && providerStamps.join() === "true,false",
      `waitOutProvider: a stop ends the wait, null, the stamp turned off (${providerStamps})`);
    // The caller's stop reaches each probe, so a hung one ends with it; the reason cut at 200 and a refusal's why at
    // 160; a probe that throws turns the stamp off and is thrown, not waited past (review pass 2, mutant).
    {
      const t = new ProviderOutage(() => clock);
      t.begin("r".repeat(300));
      const caller = new AbortController();
      const seen: AbortSignal[] = [];
      lines.length = 0;
      const cut = await onTheClock(() => waitOutProvider({ ...base, settled: () => 0, outage: t, wake: caller.signal, probe: async (w) => { seen.push(w); return { state: "refused", why: "w".repeat(300) }; } }));
      ok(seen.length === 1 && seen[0] === caller.signal && cut !== null && cut !== "answered" && cut.refused.length === 300
        && (lines[0] ?? "").includes(`(${"r".repeat(200)})`) && !(lines[0] ?? "").includes("r".repeat(201))
        && (lines[1] ?? "").includes(`(${"w".repeat(160)})`) && !(lines[1] ?? "").includes("w".repeat(161)),
        `waitOutProvider: the caller's stop reaches the probe; the reason cut at 200, the refusal's at 160, returned whole (${seen.length}, ${seen[0] === caller.signal})`);
      providerStamps.length = 0;
      const thrown = await onTheClock(() => waitOutProvider({ ...base, settled: () => 0, outage: t, probe: async () => { throw new Error("probe crashed"); } })).then(() => "returned", (e) => (e as Error).message);
      ok(thrown === "probe crashed" && providerStamps.join() === "true,false", `waitOutProvider: a probe that throws is thrown, the stamp turned off (${thrown}; ${providerStamps})`);
    }
  }
  ok(overran.length === 0, `no follower's-waits cell probed past its script (review pass 5; ${overran.join(", ") || "none"})`);
}

// ---------------------------------------------------------------------------
// The sleep scheduler's re-embed on an outage that made a thought a suspect (SMD-4254, review pass 2): the shipped
// numbers, which test-live runs scaled, and the back-off by time (the maintainer's decision of 2026-11-18), on a clock
// the row passes.
// ---------------------------------------------------------------------------
{
  ok(REEMBED_THOUGHT_WAIT_MS === 120_000 && REEMBED_THOUGHT_PERIOD_MS === 240_000 && REEMBED_THOUGHT_PROBE_MS === 5_000 && REEMBED_THOUGHT_BACKOFF_MS === 240_000 && REEMBED_THOUGHT_BACKOFF_MAX_MS === 3_600_000,
    `the shipped numbers: 2 min a wait, 4 min of isolation a period, a probe every 5 s, a 4 min back-off at first, an hour at most (${REEMBED_THOUGHT_WAIT_MS}, ${REEMBED_THOUGHT_PERIOD_MS}, ${REEMBED_THOUGHT_PROBE_MS}, ${REEMBED_THOUGHT_BACKOFF_MS}, ${REEMBED_THOUGHT_BACKOFF_MAX_MS})`);
  // A crash that ends between about 80 and 120 s, on a busy brain: a period every 30 s, each try held to the 240 s cap
  // and set down there. Backed off by time, the tries fall at 0, 480, 1200 and 2400 s — 4, 8, then 16 min after each
  // try's limit — whatever the periods between, and the next window 32 min doubled to 64, held at the hour's ceiling
  // (review pass 4).
  const b = new ThoughtWaitBackoff();
  const tries: number[] = [];
  for (let t = 0; t < 3600;) {
    if (b.skipping(t * 1000)) {
      t += 30;
      continue;
    }
    tries.push(t);
    t += 240;
    b.limited(t * 1000);
    t += 30;
  }
  const heldS = tries.length * 240;
  ok(tries.join() === "0,480,1200,2400" && b.windowMs === 3_600_000 && heldS === 960,
    `the back-off by time: a try ending at a limit backs off 4 min, then 8, 16, 32, a period every 30 s between, the next held at the hour (tries at ${tries.join()} s; next ${b.windowMs / 1000} s; held ${heldS} s of the hour)`);
  // The ceiling (review pass 4): the window doubles 240, 480, 960, 1920 s, then is held at 3600 s, the hourly rescan's
  // scale — without it the eleventh window was 68 hours. Each limit at the end of the last window, a try at once.
  const c = new ThoughtWaitBackoff();
  const windows: number[] = [];
  for (let i = 0, t = 0; i < 8; i++) {
    c.limited(t);
    const w = (c.state()?.until ?? t) - t;
    windows.push(w / 1000);
    t += w;
  }
  ok(windows.join() === "240,480,960,1920,3600,3600,3600,3600" && c.windowMs === 3_600_000,
    `the back-off's ceiling: the window doubles to 1920 s, then is held at 3600 s (windows ${windows.join()} s; next ${c.windowMs / 1000} s)`);
  // The ceiling a test passes, and a reset back to the base below it.
  const s = new ThoughtWaitBackoff(10_000, 25_000);
  s.limited(0);
  s.limited(10_000);
  s.limited(30_000);
  const scaled = JSON.stringify(s.state());
  s.reset();
  s.limited(100_000);
  ok(scaled === JSON.stringify({ until: 55_000, nextMs: 25_000 }) && JSON.stringify(s.state()) === JSON.stringify({ until: 110_000, nextMs: 20_000 }),
    `a ceiling passed: 10, 20, then 25 s held; a reset backs off the base again (${scaled} | ${JSON.stringify(s.state())})`);
  // The window's edges and a limit inside it, on a clock.
  const m = new ThoughtWaitBackoff(10_000);
  const fresh = m.state();
  const first = m.limited(1000);
  const st = JSON.stringify(m.state());
  const inside = m.skipping(10_999);
  const atEnd = m.skipping(11_000);
  const insideLimit = m.limited(5000);
  const unchanged = JSON.stringify(m.state());
  const second = m.limited(11_000);
  ok(fresh === null && first && st === JSON.stringify({ until: 11_000, nextMs: 20_000 }) && inside && !atEnd && !insideLimit && unchanged === st
      && second && JSON.stringify(m.state()) === JSON.stringify({ until: 31_000, nextMs: 40_000 }),
    `the window: a limit backs off its window from then and doubles the next; such an outage within it sets down at once, at its end it waits; a limit within it begins none (${fresh} | ${first} ${st} | ${inside} ${atEnd} | ${insideLimit} ${unchanged} | ${second} ${JSON.stringify(m.state())})`);
  // Reset — re-embed drained, or a suspect recorded failed alone: no state, waits at once, and a limit backs off the base again.
  for (const when of ["in a window", "after it, a try due"] as const) {
    const r = new ThoughtWaitBackoff(10_000);
    r.limited(0);
    r.limited(10_000);
    const now = when === "in a window" ? 15_000 : 40_000;
    const before = r.skipping(now);
    r.reset();
    const reset = r.state();
    const waits = !r.skipping(now);
    r.limited(now);
    ok(before === (when === "in a window") && reset === null && waits && JSON.stringify(r.state()) === JSON.stringify({ until: now + 10_000, nextMs: 20_000 }),
      `reset ${when}: no state, such an outage waited out at once, and a limit backs off the base again (${JSON.stringify(r.state())})`);
  }
}

report();
