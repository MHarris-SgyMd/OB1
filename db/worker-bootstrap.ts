/**
 * worker-bootstrap.ts — the one place the db/ claim workers bootstrap their
 * provider egress (and, from SMD-2303's later slices, identity and error
 * classification). SMD-2134 cut 3.
 *
 * Before this, extract-entities.ts, consolidate.ts and reembed.ts each carried
 * a near-identical egress banner and blanket gate that differed only in the
 * verb of the refusal ("extracted" / "judged" / "re-embedded"), and
 * sync-linear.ts a fourth variant. They now share this module, and
 * test-cli.ts's census holds that no other db/ file reaches egress.ts's
 * `refusesEverything` or `describeEgress` directly.
 *
 * These functions RETURN their outcome — a refusal string, or null when at
 * least one call would go through — and never call process.exit or touch the
 * sql client. extract-entities.ts's, consolidate.ts's and reembed.ts's
 * importable run() turn the result into a return code (SMD-2304). Banners are
 * returned as strings for the caller to print with its own label and spacing;
 * a follower's waits (SMD-2636) and throughOutage say their lines through the
 * caller's writer, and run the statements the caller hands them.
 */

import { describeEgress, hostOf, refusesEverything, type EgressPolicy, type EgressUnit } from "../server-portable/egress.ts";
import { isRedirect, ProviderError, providerDown, refuseRedirect, refusesLength, type ProviderEndpoint } from "../server-portable/embed.ts";
import { DecisionRefused, jevInfo, type JevConfig } from "../server-portable/jev.ts";
import { modelCall } from "../server-portable/model-call.ts";
// ProviderEndpoint's `headers` are what probeChat sends, as the workers' own calls do.
import { hashKey, parseKeyRecords, type Scope } from "../server-portable/auth.ts";
import { SqlStore } from "../server-portable/store-sql.ts";
import type { AgentResolution } from "../server-portable/store.ts";
import { sleepUnless } from "./lease.ts";

// ── Egress ───────────────────────────────────────────────────────────────────

/**
 * One banner line: what the gate does for calls to this endpoint under this
 * policy, in words. The worker prints it under its own `  egress:` label.
 */
export function egressDescription(endpoint: ProviderEndpoint, policy: EgressPolicy, localKnobKey: string): string {
  return describeEgress(endpoint, policy, localKnobKey);
}

/**
 * The bare reason every call to this endpoint would be refused, or null when at
 * least one would go through. `units` are what a row of the pass carries; left
 * undefined it is every unit a keyed caller carries (KEYED_UNITS: an actor
 * credited optimistically before a worker key has, or has not, resolved, and a
 * row's units; never plugin, which names a plugin's model call alone). A
 * caller that wants the worker's full "Nothing would be <verb>" sentence uses
 * blanketGate; sync-linear.ts, and reembed.ts's blurbs warning, wrap the bare
 * reason in their own text and use this.
 */
export function egressRefusal(
  endpoint: Pick<ProviderEndpoint, "base" | "local">,
  policy: EgressPolicy,
  units?: readonly EgressUnit[],
): string | null {
  return units === undefined ? refusesEverything(endpoint, policy) : refusesEverything(endpoint, policy, units);
}

/**
 * What a refusal advises under an egress policy that did not parse (SMD-5749),
 * or null when the policy parsed and the worker's own advice stands. Until it
 * parses the gate reads no term (SMD-4190), so no allow term is a way out, and
 * none is suggested: the knobs that did not parse are named, to be corrected.
 * An endpoint declared local is never gated, so `local`, the caller's own
 * clause for that ("declare the endpoint local (OB1_LLM_LOCAL=1) if it is"),
 * stays a way out where the caller has one. `opens`: the remedy begins a
 * sentence. Every worker that advises on a refusal says this one text; the
 * blanket gate's, the digest's, the profile's, board-sync's, the findings'
 * and metadata-norm's.
 */
export function unparsedRemedy(policy: Pick<EgressPolicy, "problems">, opts: { local?: string; opens?: boolean } = {}): string | null {
  if (!policy.problems.length) return null;
  // Each problem opens with its knob (egress.ts, resolveEgressPolicy and parseEgressTerms).
  const knobs = [...new Set(policy.problems.map((p) => /^(OB1_EGRESS_[A-Z]+):/.exec(p)?.[1]).filter((k): k is string => k !== undefined))];
  const named = knobs.length ? knobs.join(" and ") : "the egress settings the reason names";
  const remedy = `correct ${named}, which did not parse (no term lets anything out until the egress policy does)${opts.local ? `, or ${opts.local}` : ""}`;
  return opts.opens ? remedy.charAt(0).toUpperCase() + remedy.slice(1) : remedy;
}

/**
 * The refusal a claim worker prints before it claims anything: a policy that
 * would refuse whatever the row (SMD-1903) stops the pass rather than fail every
 * row in the pool one at a time. Returns the full sentence, or null when the
 * pass may run. `verb` is the pass's own word for what it does; the remedy tail
 * is one text for every worker, and under a policy that did not parse it is
 * unparsedRemedy's, which suggests no allow term (SMD-5749).
 */
export function blanketGate(opts: {
  endpoint: Pick<ProviderEndpoint, "base" | "local">;
  policy: EgressPolicy;
  units?: readonly EgressUnit[];
  verb: string;
  localKnobKey: string;
}): string | null {
  const reason = egressRefusal(opts.endpoint, opts.policy, opts.units);
  if (reason === null) return null;
  const unparsed = unparsedRemedy(opts.policy, { local: `declare the endpoint local (${opts.localKnobKey}=1) if it is`, opens: true });
  if (unparsed) return `Nothing would be ${opts.verb}: ${reason}. ${unparsed} — in words, before a pass that would fail every row it claims.`;
  return `Nothing would be ${opts.verb}: ${reason}. Declare the endpoint local (${opts.localKnobKey}=1) if it is, name what may leave in OB1_EGRESS_ALLOW, or set OB1_EGRESS_POLICY — in words, before a pass that would fail every row it claims.`;
}

/**
 * The re-gate after identity: the blanket gate above credited an actor because a
 * worker key was set, but the key did not resolve to a name, so the pass carries
 * no actor after all and is asked again without one (SMD-2303, from the workers'
 * third review pass). `reason` is egressRefusal(..., ROW_UNITS).
 */
export function regateMessage(verb: string, reason: string): string {
  return `Nothing would be ${verb}: ${reason} — the worker key did not resolve, so the pass carries no actor for an actor: term to name.`;
}

// ── Identity ─────────────────────────────────────────────────────────────────

/** What a worker key resolved to: an agent id (null when it did not resolve) and the key's own name (undefined then), the egress gate's `actor:` unit. */
export type WorkerIdentity = { agentId: string | null; keyName: string | undefined };

/**
 * The scopes a worker's key may hold: those the server lets add a thought
 * (auth.ts canCapture). A worker writes under its key's agent — mentions,
 * edges, proposals, the agent's own first sight — so a read key, which the
 * server registers no write tool for, names no worker (SMD-2667).
 */
const WORKER_SCOPES: readonly Scope[] = Object.freeze(["capture", "write"]);

/**
 * The claim workers' identity bootstrap (SMD-2303), extract-entities.ts's and
 * consolidate.ts's ~45-line block in one place. The same decision the server
 * makes: OB1_WORKER_KEY must be a key MCP_ACCESS_KEYS holds, of a caller's
 * scope — one the server would refuse, a forwarder's included (SMD-2284), is no
 * identity here either — and of one the server lets write (WORKER_SCOPES): a
 * read key is refused in every mode, a run that writes nothing included, before
 * the registry is asked (SMD-2667). The record's own name and scope are what get
 * registered. Resolution goes through the store's capped path
 * (SqlStore.resolveAgent, which bounds lock_timeout so a lookup of a locked
 * registry holds its connection for the cap, not the lock — what the raw
 * `resolve_agent` the workers ran did not), on a one-connection store of its
 * own that it opens and closes.
 *
 * Returns the resolved identity, or a refusal the caller prints before it closes
 * its own sql and exits 2. It never calls process.exit or touches the caller's
 * sql; the `agent:` line and the warnings go through the injectable writers
 * (SMD-2304's run() captures them). The caller decides its own actor label from
 * `keyName` — extract carries the key's name or none, consolidate falls back to
 * its audit label — and re-gates egress when `keyName` is undefined.
 */
export async function workerIdentity(
  url: string,
  /** The environment, read for OB1_WORKER_KEY and MCP_ACCESS_KEYS (process.env at the call sites). */
  env: Record<string, string | undefined>,
  opts: {
    /** The warning printed when OB1_WORKER_KEY is unset — its wording differs per worker. */
    noKeyWarning: string;
    write?: (line: string) => void;
    warn?: (line: string) => void;
    /**
     * An error of the lookup's that this says is the database not answering
     * is thrown, for the caller to wait out (a follower's start, SMD-2752),
     * rather than warned about with the rows going on unattributed.
     */
    outage?: (e: unknown) => boolean;
    /**
     * The registry's lookup: unset, SqlStore.resolveAgent on the one-connection
     * store this opens and closes. A test's stand-in sees what is asked of it.
     */
    resolve?: (a: { keyHash: string; label: string; scope: string }) => Promise<AgentResolution>;
  },
): Promise<{ ok: true; identity: WorkerIdentity } | { ok: false; message: string }> {
  const write = opts.write ?? ((l: string) => console.log(l));
  const warn = opts.warn ?? ((l: string) => console.error(l));
  const none: WorkerIdentity = { agentId: null, keyName: undefined };

  const rawKey = env.OB1_WORKER_KEY;
  if (!rawKey) {
    warn(opts.noKeyWarning);
    return { ok: true, identity: none };
  }
  if (!env.MCP_ACCESS_KEYS) {
    return { ok: false, message: "\n  OB1_WORKER_KEY is set but MCP_ACCESS_KEYS is not, so the key cannot be checked or named. Set both, as the server has them." };
  }
  const hash = hashKey(rawKey);
  // The first record of the digest whose scope lets the server write
  // (WORKER_SCOPES). A read key is a caller's the server registers no write
  // tool for, and a worker writes under its key's agent, so it is refused here
  // before the registry is asked, whatever the run's mode (SMD-2667). A
  // service's key is no caller's at all: a forwarder's names who carried
  // another key's request (SMD-2284), and n8n's run key and the coordinator's
  // are for the run path (SMD-5499). Every server refuses each as a caller,
  // and its scope is one the registry's CHECK does not hold (agents.ts,
  // recordedScope). Where the digest is listed twice (preflight fails the
  // config), a capture or write record is taken over the other.
  const matching = parseKeyRecords(env.MCP_ACCESS_KEYS).keys.filter((k) => k.sha256 === hash);
  const record = matching.find((k) => WORKER_SCOPES.includes(k.scope));
  const reader = matching.find((k) => k.scope === "read");
  if (!record && reader) {
    return { ok: false, message: `\n  OB1_WORKER_KEY is "${reader.name}", a read-scope key — the server registers no write tool for it, and a worker writes under its key's agent, so this refuses it, whatever the run. Give the worker a capture or write key of its own: cd server-portable && bun keygen.ts --name <worker> --scope capture (or write).` };
  }
  if (!record && matching.length) {
    return { ok: false, message: `\n  OB1_WORKER_KEY is "${matching[0].name}", a ${matching[0].scope}-scope key — it is no caller's and names no worker; the server refuses it as a caller, and so does this. Give the worker a key of its own: cd server-portable && bun keygen.ts --name <worker> --scope capture (or write).` };
  }
  if (!record) {
    return { ok: false, message: "\n  OB1_WORKER_KEY is not one of the keys in MCP_ACCESS_KEYS. The server would refuse it; so does this." };
  }
  const store = opts.resolve ? null : new SqlStore(url, { max: 1 });
  const resolve = opts.resolve ?? ((a: { keyHash: string; label: string; scope: string }) => store!.resolveAgent(a));
  let res: AgentResolution;
  try {
    res = await resolve({ keyHash: hash, label: record.name, scope: record.scope });
  } catch (e) {
    if (opts.outage?.(e)) throw e;
    warn(`  ⚠  could not resolve the worker's identity (${(e as Error).message}); rows will carry no agent id`);
    return { ok: true, identity: none };
  } finally {
    await store?.close();
  }
  // Outside the resolve's try: a writer that throws on the agent line is the
  // writer's error, not an identity that did not resolve (SMD-2304 review pass 2).
  if (!res.ok && res.error === "REVOKED") {
    return { ok: false, message: `\n  The worker's key was revoked at ${res.revokedAt}${res.reason ? ` (${res.reason})` : ""}. Refusing to run.` };
  }
  if (res.ok) {
    write(`  agent:  ${record.name} (${record.scope}, ${res.agentId})`);
    return { ok: true, identity: { agentId: res.agentId, keyName: record.name } };
  }
  warn(`  ⚠  resolve_agent answered ${res.detail}; rows will carry no agent id`);
  return { ok: true, identity: none };
}

// ── Errors ───────────────────────────────────────────────────────────────────

/**
 * What an error from the provider is about.
 *
 *   thought   — a fact about this thought: a timeout (the corpus run showed the
 *               same long documents exceed the limit every time), a 400 naming
 *               the input's length, a body that was not JSON. Recorded failed;
 *               --retry-failed revisits it.
 *   transient — says nothing about the thought: 429, 5xx, a dropped connection.
 *               Paused and retried; if it persists, THIS row is recorded failed
 *               with the error (so a thought that reliably draws a 500 becomes
 *               visible rather than cycling through the pool for ever) and the
 *               worker stops, leaving its other leases to the pool.
 *   fatal     — the request itself is wrong for this provider: 401/403 (the
 *               key), 404 (the model), or a 400 about the request's shape. The
 *               next thought would fail the same way, so every worker stops at
 *               once and the run exits 2, with nothing marked failed.
 */
export type ErrorKind = "thought" | "transient" | "fatal";

/**
 * The longest --timeout a model call takes, in whole seconds: the call's
 * signal is AbortSignal.timeout(seconds × 1000), which throws past 2^53 − 1
 * ms, so every call failed at once and extract marked every thought failed
 * (SMD-2304).
 */
export const MAX_CALL_TIMEOUT_S = Math.floor(Number.MAX_SAFE_INTEGER / 1000);

/** The back-off between retries of a transient provider failure, one pause per attempt. */
export const TRANSIENT_PAUSES_MS = [5_000, 15_000, 45_000];

/**
 * Classify a provider error for a claim worker (SMD-2303) — extract-entities.ts's
 * and consolidate.ts's identical function, less the one rule extract adds. A
 * timeout is the thought's (retry it later); a 429 or 5xx is transient (pause and
 * retry the call); a 400 about the input's length (refusesLength, shared with
 * embed.ts) is the thought's; any other 4xx is fatal (stop the pass), and so is a
 * redirect, which no call follows (SMD-2908); a connection
 * error is transient; anything else is the thought's. Their followers read a
 * provider error through `fault` instead, on followClassify's split, not this
 * function's rules (SMD-2636 PR 3a).
 *
 * `maxTokensFatal` (extract only): a 400 naming the answer budget
 * (max_tokens/max_completion_tokens) is about the REQUEST — the same shape goes to
 * every thought — so it is fatal rather than read as this thought's length
 * (refusesLength matches "tokens") and failing the pool one row at a time.
 * Under --follow, `fault` reads it through EXTRACT_REQUEST_FIELDS, widened.
 */
export function classifyError(e: unknown, opts: { maxTokensFatal?: boolean } = {}): ErrorKind {
  const status = (e as { status?: number }).status;
  const msg = (e as Error).message ?? "";
  const name = (e as Error).name ?? "";
  if (name === "TimeoutError" || /timed out/i.test(msg)) return "thought";
  if (status === 429 || (status !== undefined && status >= 500)) return "transient";
  // A redirect refused (SMD-2908): the base redirects every call, as a 4xx refuses every one.
  if (status !== undefined && isRedirect(status)) return "fatal";
  if (opts.maxTokensFatal && status === 400 && /max_tokens|max_completion_tokens|completion tokens/i.test(msg)) return "fatal";
  if (status === 400 && refusesLength(status, msg)) return "thought";
  // The decision tier's 422: one decision it cannot read faithfully (jev.ts, SMD-3326) — this thought's, so it is
  // recorded failed with the tier's words, not a stop of every worker that the next run meets again.
  if (e instanceof DecisionRefused) return "thought";
  if (status !== undefined && status >= 400 && status < 500) return "fatal";
  if (/ECONNREFUSED|ECONNRESET|EAI_AGAIN|ENOTFOUND|fetch failed|Unable to connect|socket/i.test(msg)) return "transient";
  return "thought";
}

/** The host a provider's base URL names, its query and fragment cut first (a query may hold a key). */
export function providerHost(base: string): string {
  return hostOf(base.replace(/[?#].*$/, ""));
}

/**
 * A provider's failure in words this code owns (SMD-5544): the host `base` names, and the status it answered or the
 * runtime's code. Never the provider's own words (an error body may echo the prompt, a thought, or the Authorization
 * header) nor the URL (a base's query may hold a key, and Telegram's path holds its bot token): an allowlist, not a
 * mask. The one allowlist: withProviderRetry's lines say it, and lint-sweep.ts's providerReason adds its hints to it.
 */
export function providerFailure(e: unknown, base: string): string {
  const host = providerHost(base);
  if (e instanceof ProviderError) {
    if (e.kind === "http") return `${host} answered ${e.status ?? "with an error"}`;
    if (e.kind === "timeout") return `${host} did not answer in time`;
    if (e.kind === "body") return `${host}'s answer could not be read`;
    return `the egress gate refused the call to ${host}`;
  }
  // A caller's own error for a status (weekly-digest's Telegram call throws one, its message holding the body).
  const status = (e as { status?: unknown })?.status;
  if (typeof status === "number") return `${host} answered ${status}`;
  const code = (e as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Za-z_]{2,40}$/.test(code) ? `${host}: ${code}` : `${host}: the request failed`;
}

/**
 * Retry a provider call while its failure is transient (classifyError: a 429, a 5xx, a connection's), after each of
 * `pauses`, then throw the last failure as it came; any other failure is thrown at once. bio-profile.ts's,
 * metadata-norm.ts's and weekly-digest.ts's one retry, each a copy of it before SMD-5544. Each retry says a line through
 * `say` (stderr by default) in providerFailure's words for `base`, the endpoint `fn` calls. `pauses` defaults to
 * TRANSIENT_PAUSES_MS itself and is read as the retry runs, not copied when this module loads, so a suite that splices
 * that array in place cuts the pauses short (test-live.ts does).
 */
export async function withProviderRetry<T>(
  label: string,
  base: string,
  fn: () => Promise<T>,
  pauses: readonly number[] = TRANSIENT_PAUSES_MS,
  say: (line: string) => void = (line) => console.error(line),
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (classifyError(e) !== "transient" || attempt >= pauses.length) throw e;
      const pause = pauses[attempt];
      say(`  ${label}: transient failure (${providerFailure(e, base)}); retrying in ${pause / 1000}s`);
      await Bun.sleep(pause);
    }
  }
}

// ── Outages (SMD-2599) ───────────────────────────────────────────────────────

/**
 * Whether a database error says the database is not answering, rather than
 * that a statement is wrong: a --follow worker waits the first out and stops
 * on the second, as it always has. Bun's client throws a PostgresError either
 * way (measured on Bun 1.4 against a restarted and a stopped Postgres): the
 * client's own codes for a connection refused, closed or timed out, and the
 * server's SQLSTATE for a connection exception (class 08), an administrator's
 * or a crash's shutdown and "starting up" (57P01–57P03), and too many
 * connections (53300). A syntax error, a missing function or a constraint is
 * none of these, and still ends the run.
 */
export function databaseUnavailable(e: unknown): boolean {
  const { name, code, errno } = (e ?? {}) as { name?: string; code?: unknown; errno?: unknown };
  if (name !== "PostgresError" && name !== "SQLError") return false;
  if (typeof code === "string" && /^ERR_POSTGRES_(CONNECTION_|IDLE_TIMEOUT|LIFETIME_TIMEOUT)/.test(code)) return true;
  return typeof errno === "string" && (errno.startsWith("08") || ["57P01", "57P02", "57P03", "53300"].includes(errno));
}

/**
 * Which of a pass's start refusals it hit (SMD-2752): its options
 * (`usage`), the egress gate (`egress`), the lease and entity tables
 * (`tables`), a model the provider does not serve (`model`), the provider
 * refusing the call itself — a key, a base URL, a 402 (`provider`), the
 * worker key (`identity`), the extraction key another run recorded
 * (`key`), or the egress gate asked again without the worker key as its
 * actor because the key's lookup did not name it — too many connections, an
 * answer of another shape — under a policy that admits that actor alone
 * (`lookup`), or the embedding model ob1_config records, which a re-embed
 * follower never switches (`model-switch`, SMD-2679). The sleep scheduler ends on the ones no retry mends, and
 * retries `model`, `provider` and `lookup`, which a re-pull, a top-up or a
 * quieter database can (review pass 1). board-sync's two of its own end its
 * row too (SMD-3214): no LINEAR_API_KEY (`linear-key`), and an initiative
 * that is not one board (`board`); its bad interval or findings cap is
 * `usage`, its endpoint refused wholesale `egress`.
 */
export const START_REFUSALS = ["usage", "egress", "tables", "model", "provider", "identity", "key", "lookup", "linear-key", "board", "model-switch"] as const;
export type StartRefusal = (typeof START_REFUSALS)[number];

/** A pass's start, as its run reports it to `onStart`: through, with the provider answering at its probe or not yet; or refused, and why. */
export type StartResult = { ok: true; provider: "up" | "out" } | { ok: false; refused: StartRefusal };

/** The start refusals a retry cannot mend: the scheduler reads its environment once, and the database's tables, keys and registry do not change under it by waiting. */
export const PERMANENT_REFUSALS: ReadonlySet<StartRefusal> = new Set(["usage", "egress", "tables", "identity", "key", "model-switch"]);

/** The refusal a start probe's answer is: the model not served, or the provider refusing the call. */
export function probeRefusal(p: Probe): StartRefusal {
  return p.state === "missing" ? "model" : "provider";
}

/**
 * Whether the worker key's lookup should wait on a database error: an outage
 * of databaseUnavailable's, but not too many connections (53300). The lookup
 * opens a connection of its own beside the pass's pool, so at
 * max_connections the pool still answers while the lookup is refused for as
 * long as the brain is busy — a wait with no end, at every sleep. That one is
 * warned about and the rows go unattributed, as before (SMD-2752 review pass 2).
 */
export function lookupOutage(e: unknown): boolean {
  return databaseUnavailable(e) && (e as { errno?: unknown }).errno !== "53300";
}

/**
 * Whether a database error is one no wait mends (SMD-2599, review pass 4):
 * a statement or object the server refuses — SQLSTATE class 42 (a function
 * or table missing, a privilege revoked) or 28 (authorization) — or a
 * database or schema that does not exist (3D000, 3F000). followClassify's
 * `db-end` is these and a statement cancelled or past its timeout (57014), a
 * feature the server lacks (0A000) or the database dropped (57P04): every
 * follower ends on `db-end` at a claim or a thought's processing (re-embed's
 * since SMD-2679, extract's and consolidate's since SMD-2636 PR 4, whose
 * claims read this alone before, a claim's timeout costing the poll).
 */
export function databasePermanent(e: unknown): boolean {
  const { name, errno } = (e ?? {}) as { name?: string; errno?: unknown };
  if (name !== "PostgresError" && name !== "SQLError") return false;
  return typeof errno === "string" && (errno.startsWith("42") || errno.startsWith("28") || errno === "3D000" || errno === "3F000");
}

/**
 * The provider's own words in an error, without the message's lead (which
 * names the base URL): a ProviderError's `body`, or what follows
 * "failed: <status> " in the workers' own call errors (entities.ts,
 * judgePair).
 */
function providerWords(e: unknown): string {
  const body = (e as { body?: unknown }).body;
  if (typeof body === "string" && body) return body;
  return /\bfailed: \d{3} ([\s\S]*)$/.exec((e as Error).message ?? "")?.[1] ?? "";
}

/**
 * Whether a provider error says the MODEL is not there (SMD-2599): a 404
 * whose own words name a model as not found — Ollama's `model "x" not found,
 * try pulling it first`, OpenAI's and vLLM's `The model `x` does not exist`
 * or `model_not_found`. A 404 that names no model is a wrong base URL
 * (Ollama's `404 page not found`). classifyError calls both fatal; under
 * --follow a wrong base URL is probed first (`fault`, SMD-2636 PR 3a), and a
 * worker that has seen the model answer at start reads a missing model as the
 * provider's state — Ollama pulling or swapping the model —
 * and waits it out.
 */
export function modelMissing(e: unknown): boolean {
  if ((e as { status?: number }).status !== 404) return false;
  return /model_not_found|\bmodel\b[^\n]{0,160}?\b(not found|does not exist)/i.test(providerWords(e));
}

/**
 * Whether a provider error is modelMissing's and its words name `model` — the
 * model an outage then probes, where the escalation model went missing
 * after the start (review pass 2).
 */
export function missingModelIs(e: unknown, model: string): boolean {
  return modelMissing(e) && quotedNames(providerWords(e)).some((name) => sameModel(name, model));
}

/**
 * Whose one thought's error is, for a --follow worker (db/reembed.ts's first,
 * SMD-2679 PR 4a-2b review pass 4; a provider error is read through `fault`
 * on this split, extract's and consolidate's since SMD-2636 PR 3a, re-embed's
 * since PR 3b, re-embed's database error here directly): an error is the thought's only when it names the
 * thought, or when the provider answers a probe's constant text right after
 * it (`probe-decides`, the caller's probe); anything else is the database's
 * state, the provider's, or, a probe refused, the request's.
 * - `db-wait`: the database not answering — the worker stops, recording
 *   nothing, and the follower waits it out (databaseUnavailable).
 * - `db-end`: a privilege or a function gone, a feature the server lacks
 *   (0A000), the database dropped (57P04), or a statement cancelled (57014:
 *   past its statement_timeout, or an operator's pg_cancel_backend) — the
 *   follower ends, its row failed: the sleep scheduler reads the timeout as
 *   its budget's.
 * - `db-moment`: a moment's database state, a closed list — a deadlock or a
 *   serialisation retry (class 40), resources (53), a lock not available
 *   (55P03), a read-only or aborted transaction (25006, 25P02) — not the
 *   thought's: it goes back to the pool unrecorded (a poll: costs the poll).
 * - `backpressure`: the provider busy or rate-limited (503, 429) or loading
 *   the model (modelMissing) — an outage that makes no suspect: it says
 *   nothing about the thought in hand.
 * - `maybe-poison`: any other 5xx, a 408, a timeout, no connection — an
 *   outage whose thought in hand is a suspect, as a document that crashes the
 *   provider gives; a timeout with no answer `fault` probes first (SMD-2636).
 * - `thought`: the error names the thought — its length (refusesLength), the
 *   egress gate's refusal of it, its data (22xxx, 23xxx, 54xxx) — or is any
 *   other database error: a function's own guard (P0001), an invariant
 *   (OB00x), an internal error. Recorded failed, as a one-shot run records
 *   it, so a write that always fails is seen, not cycled through the pool
 *   (review pass 5). At a pool no thought is in hand: the caller reads it as
 *   a moment (a thought deleted under the pool's insert: 23503).
 * - `probe-decides`: any other 4xx, a redirect refused (SMD-2908: the probe
 *   reads one as refused, so the pass stops), a body not of the shape, a width
 *   mismatch, an error the rules do not know — Bun's client-side refusals
 *   (a TypeError, a SyntaxError) among them.
 * Pure, the worker's state apart: a stop is the caller's. Each verdict here
 * was met by a real error, Bun's SQL client's and embed.ts's (review pass 5).
 * The extraction and judge calls keep their own fetch and throw an Error
 * carrying the answer's `status` (entities.ts, consolidate.ts): read as an
 * embed.ts `http` error of that status, its words providerWords'; and a
 * call's deadline passing (timedOut) as embed.ts's `timeout` (SMD-3311).
 */
export type FollowVerdict = "db-wait" | "db-end" | "db-moment" | "backpressure" | "maybe-poison" | "thought" | "probe-decides";

/** The status of a provider's answer an error carries — an embed.ts `http` error's, or the extraction and judge calls' own Error's — else null: no answer (a deadline, no connection) or another kind (SMD-3311). */
function answerStatus(e: unknown): number | null {
  if (e instanceof ProviderError) return e.kind === "http" ? e.status ?? 0 : null;
  const status = (e as { status?: unknown } | undefined)?.status;
  return e instanceof Error && typeof status === "number" ? status : null;
}

export function followClassify(e: unknown): FollowVerdict {
  if (databaseUnavailable(e)) return "db-wait";
  const { name, errno } = (e ?? {}) as { name?: string; errno?: unknown };
  if ((name === "PostgresError" || name === "SQLError") && typeof errno === "string") {
    if (databasePermanent(e) || ["57014", "0A000", "57P04"].includes(errno)) return "db-end";
    if (/^(40|53)/.test(errno) || ["55P03", "25006", "25P02"].includes(errno)) return "db-moment";
    return "thought";
  }
  const http = answerStatus(e);
  if (e instanceof ProviderError && e.kind === "egress") return "thought";
  // The decision tier's 422 (classifyError's rule): this decision's, not the provider's state, so no probe decides it.
  if (e instanceof DecisionRefused) return "thought";
  if ((e instanceof ProviderError && e.kind === "timeout") || (http === null && e instanceof Error && timedOut(e))) return "maybe-poison";
  if (http !== null) {
    if (http === 429 || http === 503 || modelMissing(e)) return "backpressure";
    if (http >= 500 || http === 408) return "maybe-poison";
    if (refusesLength(http, e instanceof ProviderError ? e.body : providerWords(e))) return "thought";
    return "probe-decides";
  }
  if (e instanceof ProviderError) return "probe-decides";
  // A runtime error with a connection's code: the provider not reached.
  if (providerDown(e)) return "maybe-poison";
  return "probe-decides";
}

/**
 * What a follower does with a provider error (SMD-2636: one copy, extract's and consolidate's since PR 3a, re-embed's
 * since PR 3b), read through followClassify's split (SMD-3311) on the maintainer's rules (2026-11-05):
 * - `pause`: the provider busy or failing — a 429, a 503, any other 5xx, a 408, no connection — paused for, then,
 *   past the pauses, an outage;
 * - `outage`: the model not served, or a deadline the probe already found unanswered (`ProviderDown`): an outage at
 *   once. `missing` may read the model's absence as `fatal` instead: extract's escalation model, which its start could
 *   not confirm;
 * - `probe`: a deadline with no answer, or a 4xx or a redirect no rule reads (a 401, 402 or 403, a 404 naming no
 *   model, a 400 neither the thought's length nor the request's shape): the probe's answer decides (`probedFault`);
 * - `thought`: the error names the thought — its length, the egress gate's refusal of it — or is a database error at
 *   write time that followClassify calls the thought's (a function's guard, the thought's data), recorded failed; the
 *   caller reads a database not answering, its end and its moment first (SMD-2636 PR 4);
 * - `fatal`: the request's shape refused (`requestFault`: a 400 naming a field every call sends whose refusal the
 *   probe's one-token call does not meet — a response_format or a reasoning_effort it does not send, an answer budget
 *   it asks one token of — so the probe would answer and read it the thought's, failing the pool row by row); a 402
 *   saying what the call asks is more than the account affords (OpenRouter's "can only afford", which the probe's one
 *   token is not); a deadline whose probe was refused (`ProbeRefused`): every worker stops, exit 2.
 * `suspect`: whether an outage it begins makes the thought in hand a suspect — retried alone after it and blamed only on
 * a probe (ProviderOutage's isolated mode), or, in the subject sweep, recorded failed if it meets the provider again
 * right after a probe answers — not on backpressure (a 429, a 503, the model not served), which says nothing
 * about the thought.
 */
export type FollowerFault = { act: "pause" | "outage" | "probe" | "thought" | "fatal"; suspect: boolean };
export function fault(e: unknown, o: { requestFault?: (e: unknown) => boolean; missing?: (e: unknown) => "outage" | "fatal" } = {}): FollowerFault {
  if (e instanceof ProviderDown) return { act: "outage", suspect: true };
  if (e instanceof ProbeRefused) return { act: "fatal", suspect: true };
  // Before the verdict: followClassify reads a 400 naming tokens as the thought's length.
  const status = answerStatus(e);
  if (o.requestFault?.(e)) return { act: "fatal", suspect: true };
  // The account short of what the call asks, which the probe's one token is not (review pass 1).
  if (status === 402 && /afford/i.test(errorWords(providerWords(e)))) return { act: "fatal", suspect: true };
  switch (followClassify(e)) {
    case "backpressure":
      return modelMissing(e) ? { act: o.missing?.(e) ?? "outage", suspect: false } : { act: "pause", suspect: false };
    case "maybe-poison":
      // A deadline with no answer is the probe's to decide; any other is the provider's: paused for.
      return { act: status === null && deadline(e) ? "probe" : "pause", suspect: true };
    case "probe-decides":
      return { act: "probe", suspect: true };
    default:
      return { act: "thought", suspect: true };
  }
}

/** A call's deadline passing with no answer: embed.ts's `timeout`, or the workers' own fetch's (timedOut). */
function deadline(e: unknown): boolean {
  return (e instanceof ProviderError && e.kind === "timeout") || (e instanceof Error && timedOut(e));
}

/**
 * Whose a `probe` fault is, by the probe the follower made after it (SMD-2636 PR 3a): answered, the thought's (a
 * content filter, a 400 about its text); refused, the request's, every worker stopped (a key revoked, a base URL
 * gone); no answer, or the model not served, the provider's outage, the thought a suspect.
 */
export function probedFault(p: Probe): "thought" | "fatal" | "outage" {
  return p.state === "up" ? "thought" : p.state === "refused" ? "fatal" : "outage";
}

/**
 * Whether a provider's 400 names one of `fields`, a field every call of the worker's sends: the request's shape,
 * refused (`fault`'s `requestFault`). Read from the provider's own error words, not the body whole, which may echo the
 * request's input — a thought naming a field (review pass 1).
 */
export function requestShapeRefused(e: unknown, fields: RegExp): boolean {
  return answerStatus(e) === 400 && fields.test(errorWords(providerWords(e)));
}

/**
 * The fields every extraction call sends whose refusal the probe's one-token call does not meet (SMD-2636 PR 3a): the
 * answer budget (max_tokens, max_completion_tokens, a provider's "completion tokens"), response_format, reasoning_effort,
 * the penalised retry's frequency_penalty — the closing remedy's list. extract-entities.ts's `requestFault`.
 */
export const EXTRACT_REQUEST_FIELDS = /max_tokens|max_completion_tokens|completion tokens|response_format|reasoning_effort|frequency_penalty/i;

/**
 * The same for every judge call (SMD-2636 PR 3a): response_format and reasoning_effort, the closing remedy's two. No
 * answer budget: the judge sends none, so a 400 naming one is a gateway's default overflowing a long pair, the thought's
 * length (review pass 1). consolidate.ts's `requestFault`.
 */
export const JUDGE_REQUEST_FIELDS = /response_format|reasoning_effort/i;

/**
 * A provider's own error words: a JSON body's error message, param and code, and a gateway's upstream words
 * (OpenRouter's `metadata.raw`), when it is one; else the words as they came — a body cut at the callers' 300
 * characters, which no longer parses, among them (review pass 2).
 */
function errorWords(words: string): string {
  try {
    const body = JSON.parse(words) as { error?: unknown; message?: unknown };
    const err = body?.error;
    if (typeof err === "string") return err;
    if (err && typeof err === "object") {
      const o = err as Record<string, unknown>;
      const raw = (o.metadata as { raw?: unknown } | undefined)?.raw;
      return [o.message, o.param, o.code, raw].filter((v): v is string => typeof v === "string").join(" ");
    }
    if (typeof body?.message === "string") return body.message;
  } catch {
    // Not JSON: the words as they came.
  }
  return words;
}

/**
 * Whether two model names are one model: equal, or one the other with
 * Ollama's implied `:latest` tag. Compared whole — `qwen3` is not
 * `qwen3:32b`, which a substring test read as one (review pass 3).
 */
export function sameModel(a: string, b: string): boolean {
  return a === b || a === `${b}:latest` || b === `${a}:latest`;
}

/**
 * The names a provider's words quote — `model "x" not found`, "The model
 * `x` does not exist" — read from the error message of a JSON body when it
 * is one, so the body's own JSON quoting is not read as names.
 */
function quotedNames(words: string): string[] {
  let text = words;
  try {
    const body = JSON.parse(words) as { error?: unknown; message?: unknown };
    const err = body?.error as { message?: unknown } | string | undefined;
    const message = typeof err === "string" ? err : typeof err?.message === "string" ? err.message : typeof body?.message === "string" ? body.message : undefined;
    if (typeof message === "string") text = message;
  } catch {
    // Not JSON: the words as they came.
  }
  return [...text.matchAll(/["'`\u201c\u201d]([^"'`\u201c\u201d\s]+)["'`\u201c\u201d]/g)].map((m) => m[1]);
}

/** Whether a provider error is a call's deadline passing — classifyError's "thought" for a timeout. */
export function timedOut(e: unknown): boolean {
  return (e as Error).name === "TimeoutError" || /timed out/i.test((e as Error).message ?? "");
}

/**
 * The probe's whole prompt. Fixed, and no thought's: the probe sends nothing
 * of the brain's, so the egress gate (which governs a row's text) has nothing
 * to read in it. The suites' stub providers answer it apart from a real call.
 */
export const PROBE_PROMPT = "Reply with the word OK.";

/**
 * What one probe found. `up`: the model answered, or the provider answered a
 * way the next real call will judge (a 400 for the probe's own `max_tokens`,
 * say). `out`: no answer, a timeout, a 408, a 429 or a 5xx — `unanswered`
 * (probeChat's) when no answer came within its limit or the answer's body
 * never arrived, the provider holding the call, not refusing it nor erring on
 * it (SMD-3306 PR 6b-1: the subject sweep reads a call aborted in hand, this
 * after it, as a hang). `missing`: a 404 naming the model. `refused`: a 401,
 * 402 or 403 (the key), or a 404 naming no model (the base URL).
 */
export type Probe = { state: "up" } | { state: "out" | "missing" | "refused"; why: string; /** The typed-decision tier's probe found it (probeTier), not the chat endpoint's. */ tier?: true; unanswered?: true };

/**
 * One chat call of one token to `model` at `endpoint` (SMD-2599): the check a
 * --follow worker makes at start and while it waits out an outage. A chat
 * call, not preflight's GET /models: Ollama answers /models while its chat
 * endpoint answers 503 (busy) or the model is still being pulled, so only the
 * call the pass makes says the pass can go on.
 */
export function probeChat(endpoint: Pick<ProviderEndpoint, "base" | "headers"> & { local?: boolean }, model: string, timeoutMs: number, wake?: AbortSignal): Promise<Probe> {
  // Through the model-call seam (SMD-3379 PR 2a): a probe is one of the model server's calls too. A hook that ends
  // its wait on `wake` reads as the stop does (review pass 1); any other failure of the seam's — a hook's refusal, its
  // bug — is thrown, not read as the provider out, which would park a worker waiting on an outage (review pass 2).
  return modelCall({ type: "chat", model, base: endpoint.base, local: endpoint.local, purpose: "probe", ...(wake ? { signal: wake } : {}) }, () => probeExchange(endpoint, model, timeoutMs, wake))
    .catch((e: unknown): Probe => {
      if (wake?.aborted) return { state: "out", why: "the probe was stopped" };
      throw e;
    });
}

/** probeChat's exchange, once the seam lets it run: the one-token request and its answer read. */
async function probeExchange(endpoint: Pick<ProviderEndpoint, "base" | "headers">, model: string, timeoutMs: number, wake?: AbortSignal): Promise<Probe> {
  let r: Response;
  try {
    r = await fetch(`${endpoint.base}/chat/completions`, {
      method: "POST",
      headers: endpoint.headers,
      body: JSON.stringify({ model, messages: [{ role: "user", content: PROBE_PROMPT }], max_tokens: 1 }),
      // The probe's deadline is the one deadline, as the workers' calls' are;
      // `wake` (the pass's stop) ends it sooner, as "out".
      signal: wake ? AbortSignal.any([AbortSignal.timeout(timeoutMs), wake]) : AbortSignal.timeout(timeoutMs),
      timeout: false,
      // Not followed, as the pass's own calls follow none (SMD-2908).
      redirect: "manual",
    });
  } catch (e) {
    if (wake?.aborted) return { state: "out", why: "the probe was stopped" };
    return timedOut(e) ? { state: "out", why: `no answer to a one-token call in ${timeoutMs / 1000} s`, unanswered: true } : { state: "out", why: (e as Error).message };
  }
  // A redirect is refused, as the pass's every call to this base would be: never read as up (SMD-2908).
  const redirected = refuseRedirect("Probe", endpoint.base, r);
  if (redirected) return { state: "refused", why: redirected.message };
  let words = "";
  let unread = false;
  try {
    words = (await r.text()).slice(0, 300);
  } catch {
    unread = true;
  }
  const why = `${r.status} ${words}`.trimEnd();
  // An answer whose body never arrived is a provider hung mid-answer, not
  // one that answered (review pass 2) — whatever its status: an unread 404
  // cannot be told from a wrong URL, nor an unread 401 from a key refused
  // (review pass 3).
  if (unread) return { state: "out", why: `${r.status}, and the answer did not arrive`, unanswered: true };
  if (r.ok) return { state: "up" };
  // A 408 is the provider's outage, as followClassify reads one (SMD-3311):
  // read as up, the follower's next call met it again and failed its suspect.
  if (r.status === 429 || r.status === 408 || r.status >= 500) return { state: "out", why };
  if (modelMissing({ status: r.status, body: words })) return { state: "missing", why };
  if (r.status === 404 || r.status === 401 || r.status === 402 || r.status === 403) return { state: "refused", why };
  return { state: "up" };
}

/**
 * The typed-decision tier's probe, for consolidate's decide mode (SMD-3115): its /info, which sends no text.
 * `up` when it serves `model`; `missing` when it serves another (the pass key names the decider, so another
 * model's verdicts would be recorded under the wrong name); `out` when it does not answer (no answer, a timeout,
 * a 429 or a 5xx, and a 408 since SMD-3311); `refused` when the address answers as something else (any other 4xx, a
 * redirect since SMD-2908, or not ob1-jev/1).
 */
export async function probeTier(jev: JevConfig, model: string, timeoutMs: number, wake?: AbortSignal): Promise<Probe> {
  try {
    const info = await jevInfo(jev, { timeoutMs, ...(wake ? { signal: wake } : {}) });
    return info.model.name === model ? { state: "up" } : { state: "missing", why: `the tier at ${jev.endpoint.base} serves ${info.model.name}, not ${model}`, tier: true };
  } catch (e) {
    if (wake?.aborted) return { state: "out", why: "the probe was stopped", tier: true };
    const why = `the tier at ${jev.endpoint.base}: ${((e as Error).message ?? "").slice(0, 200)}`;
    const err = e as { kind?: string; status?: number };
    // A 408 is the tier's outage, as probeChat reads one (SMD-3311 review pass 1): read as refused, an
    // outage over the decide call's 408 settled at once and its next 408 failed the suspect.
    // A redirect, which the tier's client refuses (SMD-2908), is an address answering as something else too: refused,
    // not an outage waited out.
    const answeredAsOther = err.kind === "body" || (err.status !== undefined && (isRedirect(err.status) || (err.status >= 400 && err.status < 500 && err.status !== 429 && err.status !== 408)));
    return { state: answeredAsOther ? "refused" : "out", why, tier: true };
  }
}

/**
 * A call that failed where the probe after it got no answer either: thrown
 * by a worker that reads its own timeouts (consolidate's pairs) so the
 * worker's catch takes it for the outage it is (SMD-2599).
 */
export class ProviderDown extends Error {
  override name = "ProviderDown";
}

/**
 * A call that failed where the probe after it was refused — a deadline, and then a key or a base the probe could not
 * pass: thrown by a worker that probes its own timeouts (consolidate's pairs) so the worker's catch reads it the
 * request's, as `probedFault` reads extract's (SMD-2636 PR 3a, review pass 1). `tier`: the decision tier's probe refused it.
 */
export class ProbeRefused extends Error {
  override name = "ProbeRefused";
  tier?: true;
}

/**
 * Whether the provider lists `model` (SMD-2599, review pass 3): GET /models,
 * which loads no model, where a chat probe of a large escalation model loaded
 * it at every start and evicted the model the first call needs. `listed`
 * when a listed id is the model (`sameModel`). `unlisted` only when the list
 * names models by the names chat takes — `reference`, a model chat has just
 * answered for, is listed by its own name — and no listed id shares the
 * model's base, the name before its last `:` tag (review pass 4: Gemini
 * lists `models/<name>`, llama-server one alias for any name, OpenRouter
 * not its `:nitro` variants, so an unlisted id there proved nothing).
 * Anything else — another status, another shape, no answer — is `unknown`.
 */
export async function modelListed(endpoint: Pick<ProviderEndpoint, "base" | "headers">, model: string, reference: string, timeoutMs: number, wake?: AbortSignal): Promise<"listed" | "unlisted" | "unknown"> {
  try {
    const r = await fetch(`${endpoint.base}/models`, {
      method: "GET",
      headers: endpoint.headers,
      signal: wake ? AbortSignal.any([AbortSignal.timeout(timeoutMs), wake]) : AbortSignal.timeout(timeoutMs),
      timeout: false,
      // Not followed (SMD-2908): a 3xx is not ok, so unknown.
      redirect: "manual",
    });
    if (!r.ok) {
      void r.body?.cancel().catch(() => {});
      return "unknown";
    }
    const body = (await r.json()) as { data?: unknown };
    if (!Array.isArray(body?.data) || body.data.length === 0) return "unknown";
    const ids = body.data.map((m) => (m as { id?: unknown })?.id).filter((id): id is string => typeof id === "string");
    if (ids.length === 0) return "unknown";
    if (ids.some((id) => sameModel(id, model))) return "listed";
    if (!ids.some((id) => sameModel(id, reference))) return "unknown";
    const base = model.includes(":") ? model.slice(0, model.lastIndexOf(":")) : model;
    return ids.some((id) => id === base || id.startsWith(`${base}:`)) ? "unknown" : "unlisted";
  } catch {
    return "unknown";
  }
}

/** Whether a probe found the provider still out: no answer, or the model missing. */
export function isOut(p: Probe): p is Extract<Probe, { why: string }> {
  return p.state === "out" || p.state === "missing";
}

/**
 * Probe on outageWait's schedule until a probe `settles` (SMD-2599), and
 * return that probe — null when `wake` aborted first. An outage settles on
 * anything but out or missing (`isOut`): up, or refused, which
 * waitOutProvider's follower stops on (SMD-2636 PR 2; the subject sweep's own
 * wait leaves it to the next real call). The start's wait settles on
 * anything but out, so a model the provider turns out not to serve, once it
 * answers, is refused there rather than waited on for ever (review pass 2).
 */
export async function probeUntil(probe: () => Promise<Probe>, wake: AbortSignal, settles: (p: Probe) => boolean, sleep: (ms: number, wake: AbortSignal) => Promise<void> = sleepUnless, from = 0, everyMs?: number): Promise<Probe | null> {
  // `from`: the schedule's first step — an outage that comes back at once carries on from the last one's (waitOutProvider's, SMD-2679, SMD-2636 PR 2).
  // `everyMs`: a fixed interval in place of the schedule, no doubling (waitOutProvider's fixedProbeMs, SMD-4254).
  for (let step = from; ; step++) {
    await sleep(everyMs ?? outageWait(step), wake);
    if (wake.aborted) return null;
    const p = await probe();
    if (settles(p)) return p;
  }
}

/**
 * How long after a probe answered a thought in hand at the outage still
 * counts as "right after": the pauses (65 s) and a slow model call or two
 * past the re-claim, which comes first in the pool (the row keeps its
 * enqueued_at).
 */
export const SUSPECT_WINDOW_MS = 15 * 60_000;

/**
 * SUSPECT_WINDOW_MS as ProviderOutage reads it when one is made, its window's default and the base a caller's own
 * window adds to (the subject sweep's): read as it runs, so a live suite shortens it in its own process (SMD-3306 PR
 * 6b-1).
 */
export const SUSPECT_WINDOW = { ms: SUSPECT_WINDOW_MS };

/**
 * The outages a suspect retried alone must be in hand at, each probe after it unanswered, before it is its own (SMD-2641,
 * the maintainer's N of 2026-11-10): a provider that crashes on a timer must land on the same lone suspect three times
 * to fail it, as a poison thought does every time; one crash fails nothing.
 */
export const ALONE_OUTAGES = 3;

/**
 * A --follow worker's provider outage (SMD-2599): why it began, and the
 * thoughts in hand when it did. While `reason` is set the pass stops after
 * the thought in hand and the follower probes; `end()` clears it when a probe
 * answers. A thought in hand at an outage goes back to the pool, not failed —
 * but one that draws a provider error again right after the provider has
 * answered a probe is the thought's own (a document that crashes the server
 * every time), and `begin` says so, so it is recorded failed and visible
 * rather than cycling through the pool for ever. "Right after" is within
 * SUSPECT_WINDOW_MS of the probe that answered, or the window a caller whose
 * calls run longer gives: a thought another process finished meanwhile, and
 * an edit re-queued hours later, meets a later outage as any other thought
 * does (review pass 1).
 *
 * **Isolated** (`isolate`, SMD-2641; extract's and consolidate's followers since PR 1, re-embed's since PR 2, the
 * maintainer's rules of 2026-11-10; the subject sweep keeps the rule above): with
 * several workers that rule is a race — a poison thought's crash fails the innocent thought beside it as often as
 * itself — and a provider that crashes on a timer fails whichever suspect it meets first after the window opens. So,
 * once a probe answers, the follower retries the outage's suspects one at a time (`isolating`: one worker, a batch of
 * one, the pool's order, each suspect handed back at its front), and a suspect that errs again alone is blamed only on
 * a probe made at once (`blames`, then `blame`): answered, the provider is up while this thought fails — its own; no
 * answer, an outage it was alone at, and at the ALONE_OUTAGES-th its own. A new outage while isolating keeps the suspects not yet retried; isolation ends as
 * each settles (finished, or recorded failed), when the isolated pass claims a thought none of them (`claimed`: they go
 * back at the pool's front, so those left are behind the backlog — edited, set back — or elsewhere: another process
 * holds them, or they were deleted), or past the window.
 * Alone means alone in this follower: under the sleep scheduler extraction, consolidation and the subject sweep share
 * the chat endpoint, each with its own outage, so another pass's poison can crash the provider under a suspect alone.
 */
export class ProviderOutage {
  reason: string | null = null;
  private endedAt = 0;
  /**
   * Thoughts in hand at the latest outage, each with the outages it was alone at since (isolated only); a new outage
   * clears them, so an earlier one's are no longer "right after" — but not one that begins while isolating.
   */
  private suspects = new Map<string, number>();
  /** byThought's mark: set as a suspect's error, its outage alone or `begin`'s `blamed` begins or joins the outage; cleared as a new one begins (SMD-4254). */
  private ofThought = false;

  /** `now` is the clock; the suite's own, to run the window without the wall clock. */
  constructor(
    private readonly now: () => number = Date.now,
    /**
     * How long after a probe answered a suspect's error is "right after" it: a caller's own, when its calls outrun 15
     * minutes (the subject sweep's, SMD-3306 PR 6b-1), or read at each error, when its calls' limit changes as it runs
     * (consolidation's beside the sweep, PR 6b-2's review pass 3).
     */
    private readonly windowMs: number | (() => number) = SUSPECT_WINDOW.ms,
    /** Retry an outage's suspects one at a time, and blame one only on a probe (SMD-2641): the class's docblock. */
    private readonly isolate = false,
  ) {}

  private window(): number {
    return typeof this.windowMs === "number" ? this.windowMs : this.windowMs();
  }

  /**
   * Begin, or join, an outage over `thoughtId`'s error — "outage" — or say it is the thought's: "thought". Isolated,
   * never "thought": a suspect alone is blamed through `blames` and `blame`, before any begin. `blamed`: the outage
   * that a suspect blamed alone at its ALONE_OUTAGES-th outage leaves — no suspect made, the thought recorded its own,
   * a thought's doing all the same (`byThought`, SMD-4254).
   */
  begin(reason: string, thoughtId?: string, blamed = false): "outage" | "thought" {
    if (!this.isolate && thoughtId !== undefined && this.reason === null && this.suspects.has(thoughtId) && this.now() - this.endedAt <= this.window()) {
      this.suspects.delete(thoughtId);
      return "thought";
    }
    if (this.reason === null) {
      // A pass isolating the last outage's suspects keeps those not yet retried (SMD-2641).
      if (!this.isolating()) this.suspects.clear();
      this.reason = reason;
      this.ofThought = false;
    }
    if (thoughtId !== undefined && !this.suspects.has(thoughtId)) this.suspects.set(thoughtId, 0);
    if (thoughtId !== undefined || blamed) this.ofThought = true;
    return "outage";
  }

  /**
   * Whether the outage in progress is a thought's doing, as far as the follower can tell (SMD-4254): begun or joined
   * over an error that made the thought in hand a suspect, a suspect's outage alone (`blame`), or the one a suspect
   * blamed alone at its last leaves (`begin`'s `blamed`). Any error making the thought in hand a suspect sets it, while
   * isolating too. Not an outage begun by backpressure — a 429, a 503, the model not served — which makes no suspect,
   * while isolating too, though the kept suspects stay. An endpoint that is simply down, first met mid-pass with a 500,
   * 502 or 504, a refused or reset connection or a timeout, makes the thought in hand a suspect too, and reads as one:
   * the follower cannot tell the two apart. waitOutProvider says it with the wait (providerWait) and, under the sleep
   * scheduler, probes it on a fixed interval (its fixedProbeMs): the scheduler leaves re-embed waiting out such an
   * outage, within a bound a wait and a cap on the period's isolation, so its suspects are retried one at a time once
   * the provider answers; any other outage sets re-embed down for the period.
   */
  get byThought(): boolean {
    return this.reason !== null && this.ofThought;
  }

  /**
   * Whether the follower's next pass isolates (SMD-2641): the last outage left suspects, its probe answered within the
   * window — one worker, a batch of one, until each settles. Past the window they are suspects no longer.
   */
  isolating(): boolean {
    if (!this.isolate || this.reason !== null || this.suspects.size === 0) return false;
    if (this.now() - this.endedAt > this.window()) {
      this.suspects.clear();
      return false;
    }
    return true;
  }

  /** Whether `thoughtId`'s error, in an isolated pass, is a suspect's again, alone: the caller probes at once and says what it found (`blame`), not `begin`. */
  blames(thoughtId: string): boolean {
    return this.isolating() && this.suspects.has(thoughtId);
  }

  /**
   * A suspect alone that erred again, by the probe made at once (SMD-2641): `answered`, the provider up while this
   * thought fails — "answered", its own; no answer, an outage it was alone at, begun over `reason` — "outage" — or, at
   * the ALONE_OUTAGES-th, "alone": its own. A suspect still, with its count, until the caller's record of it settles it
   * (`settled`): one the database keeps from its record is retried alone again (review pass 1). Past the window by the
   * time the probe ends, an outage as any thought's, its count begun again (review pass 1: the lapsed suspects were
   * isolated again for a fresh window).
   */
  blame(thoughtId: string, reason: string, answered: boolean): "outage" | "answered" | "alone" {
    if (!this.blames(thoughtId)) {
      this.begin(reason, thoughtId);
      return "outage";
    }
    if (answered) return "answered";
    const alone = (this.suspects.get(thoughtId) ?? 0) + 1;
    this.suspects.set(thoughtId, alone);
    if (alone >= ALONE_OUTAGES) return "alone";
    this.reason = reason;
    this.ofThought = true;
    return "outage";
  }

  /**
   * An isolated pass claimed `thoughtId` (SMD-2641). Its suspects go back at the pool's front (lease.ts's setFront), so
   * a thought claimed that is none of them means none is left there: moved behind the backlog (edited, or set back by
   * the sleep scheduler's abortInHand), held by another process, or deleted. The isolation ends, rather than taking
   * the backlog one thought at a time for the rest of the window (review pass 1). Ending early fails nothing: outside
   * isolation no thought is blamed, and one that errs again is a suspect again.
   */
  claimed(thoughtId: string): void {
    if (!this.suspects.has(thoughtId)) this.suspects.clear();
  }

  /** The suspects an isolated pass is retrying: its line's count. */
  get suspected(): number {
    return this.suspects.size;
  }

  /** The outages `thoughtId` was alone at, its probe unanswered (`blame`): the worker's line says it. */
  aloneAt(thoughtId: string): number {
    return this.suspects.get(thoughtId) ?? 0;
  }

  /** Where the last outage's probe schedule ended, and the caller's count of work that got past the provider when it did: resumeFrom's. */
  private reached = 0;
  private settledAtEnd = -1;

  /** A probe answered — at step `reached` of its schedule, with the caller's count of work that got past the provider at `settled` (resumeFrom's; waitOutProvider passes both, the subject sweep neither). */
  end(reached = 0, settled = -1): void {
    this.reason = null;
    this.endedAt = this.now();
    this.reached = reached;
    this.settledAtEnd = settled;
  }

  /**
   * The probe schedule's first step for an outage beginning now: where the
   * last one's ended, when it ended within `windowMs` and the count `settled`
   * has not moved since — a limit the probe passes and no work gets past,
   * whose waits then keep growing to the cap; else 0, the first wait
   * (SMD-2679 PR 4a-2b).
   */
  resumeFrom(settled: number, windowMs: number): number {
    return this.settledAtEnd >= 0 && settled === this.settledAtEnd && this.now() - this.endedAt < windowMs ? this.reached : 0;
  }

  /** A thought finished — succeeded, or recorded failed — and is a suspect no longer. */
  settled(thoughtId: string): void {
    this.suspects.delete(thoughtId);
  }
}

/**
 * The wait between a follower's checks during an outage: 5 s, doubling, at
 * most 5 min. Read as it runs, as TRANSIENT_PAUSES_MS is, so the live suite
 * shortens `first` in its own process; a spawned worker keeps these (SMD-3048).
 */
export const OUTAGE_MS = { first: 5_000, max: 300_000 };

/** The wait before check `step` (0 first) of an outage. */
export function outageWait(step: number): number {
  return Math.min(OUTAGE_MS.max, OUTAGE_MS.first * 2 ** Math.min(step, 16));
}

/**
 * Wait an outage out (SMD-2599): sleep, then `check`, on outageWait's
 * schedule, until a check resolves — true — or `wake` aborts — false, the
 * caller's stop. A check that throws what `outage` says is still the outage
 * waits again; anything else is thrown, so a database that answers with a
 * refusal (a password changed while it was down) ends the run rather than
 * being waited on for ever.
 */
export async function waitOut(opts: {
  check: () => Promise<unknown>;
  outage: (e: unknown) => boolean;
  wake: AbortSignal;
  /** db/lease.ts's sleepUnless; the suite's own, to run the schedule without the wall clock. */
  sleep?: (ms: number, wake: AbortSignal) => Promise<void>;
}): Promise<boolean> {
  const sleep = opts.sleep ?? sleepUnless;
  for (let step = 0; ; step++) {
    await sleep(outageWait(step), opts.wake);
    if (opts.wake.aborted) return false;
    try {
      await opts.check();
      return true;
    } catch (e) {
      if (!opts.outage(e)) throw e;
    }
  }
}

/**
 * A statement that outlasts the database going away (SMD-2599's rule): run
 * again after each of outageWait's waits until it answers, or null when
 * `wake` ends the wait. The statement is its own check: a `SELECT 1` on
 * another connection can answer while it cannot — the worker key's lookup
 * opens one of its own on `url`, refused a slot while the pool holds one
 * (53300) — and every pass of such a loop would begin the schedule at 5 s
 * again (SMD-2752 review pass 1). `said` keeps "not answering" to one line an
 * outage, and "answers again" to after one. Any error not
 * databaseUnavailable's is thrown. The sleep scheduler's reads (SMD-2678),
 * and a follower's start before its first claim (SMD-2752): the scheduler
 * starts a pass at every sleep, and meets a restarting database there where a
 * follower meets it once.
 */
export async function throughOutage<T>(run: () => Promise<T>, opts: {
  wake: AbortSignal;
  said: { down: boolean };
  out: (line: string) => void;
  err: (line: string) => void;
  /** db/lease.ts's sleepUnless; the suite's own, to run the schedule without the wall clock. */
  sleep?: (ms: number, wake: AbortSignal) => Promise<void>;
}): Promise<T | null> {
  const sleep = opts.sleep ?? sleepUnless;
  for (let step = 0; ; step++) {
    try {
      const r = await run();
      if (opts.said.down) { opts.out("  the database answers again"); opts.said.down = false; }
      return r;
    } catch (e) {
      if (!databaseUnavailable(e)) throw e;
      if (!opts.said.down) { opts.err(`  the database is not answering (${(e as Error).message}) — waiting for it`); opts.said.down = true; }
      await sleep(outageWait(step), opts.wake);
      if (opts.wake.aborted) return null;
    }
  }
}

// ── A follower's waits (SMD-2636) ────────────────────────────────────────────
// One copy of what extract-entities.ts, consolidate.ts and reembed.ts each kept of SMD-2599's glue: the start probe's
// refusal, the wait at the start, the wait for the database and the pass it does not end, and the leases a worker
// could not return. Each worker passes its own words and probe; the outage wait and a fault's reading are next.

/** A follower's lines: the start's and the waits'. */
export type FollowerWriter = { out: (line: string) => void; err: (line: string) => void };

/** A start refusal: which it is, for `onStart` (SMD-2752), and the line that says it. */
export type FollowerRefusal = { kind: StartRefusal; line: string };

/**
 * A follower's first probe, before it writes anything (SMD-2599): its refusal — a model unserved, the endpoint
 * refusing, or a worker's own check of what answered (extract's escalation model) — or, through, why it did not
 * answer, waited for at its start (`waitAtStart`), or null when it did. `refusal` reads only a probe that answered:
 * no answer refuses nothing at start.
 */
export async function probeAtStart(o: {
  probe: (wake?: AbortSignal) => Promise<Probe>;
  refusal: (p: Probe, wake?: AbortSignal) => Promise<FollowerRefusal | null>;
  wake?: AbortSignal;
}): Promise<{ refused: FollowerRefusal } | { out: string | null }> {
  const first = await o.probe(o.wake);
  if (first.state === "out") return { out: first.why };
  const refused = await o.refusal(first, o.wake);
  return refused ? { refused } : { out: null };
}

/**
 * A follower's wait at its start for a provider whose first probe got no answer (SMD-2599): said, and said through a
 * caller's stamper while it lasts (the sleep scheduler's, so its row says a pass waits at its start, SMD-2752);
 * probed on outageWait's schedule until a probe settles — anything but out — and that probe held to `refusal`, the
 * start's refusals. "up" when it answered and none refuses it, said; null when `wake` ended the wait.
 */
export async function waitAtStart(o: {
  /** The provider in the lines: "the provider", "the embedding provider". */
  who: string;
  /** Why the first probe got no answer. */
  why: string;
  /** What the follower holds back meanwhile and how it probes: "claims nothing until it does; it calls m at b for one token". */
  meanwhile: string;
  probe: (wake: AbortSignal) => Promise<Probe>;
  refusal: (p: Probe, wake: AbortSignal) => Promise<FollowerRefusal | null>;
  wake: AbortSignal;
  writer: FollowerWriter;
  stamper?: { startWait?: (on: boolean, answered?: boolean) => Promise<void> | void } | null;
  /** db/lease.ts's sleepUnless; the suite's own, to run the schedule without the wall clock. */
  sleep?: (ms: number, wake: AbortSignal) => Promise<void>;
}): Promise<"up" | { refused: FollowerRefusal } | null> {
  const down = Date.now();
  o.writer.err(`  ${o.who} is not answering at start (${o.why.slice(0, 200)}) — the follower ${o.meanwhile} after ${OUTAGE_MS.first / 1000} s and then twice as long each time, up to ${OUTAGE_MS.max / 60_000} min`);
  await o.stamper?.startWait?.(true);
  // Unsaid with whether the provider answered and nothing refuses the start (SMD-5704): read before the word, so a
  // provider back with a refusal (a key revoked, a model unserved) is not said as an answer, and the row says the
  // pass waits until that is read. A stop or a wake that ends the wait before a probe is answered is no answer.
  let answered: Probe | null = null;
  let refused: FollowerRefusal | null = null;
  let up = false;
  try {
    answered = await probeUntil(() => o.probe(o.wake), o.wake, (p) => p.state !== "out", o.sleep);
    if (answered !== null) {
      refused = await o.refusal(answered, o.wake);
      up = refused === null;
    }
  } finally {
    await o.stamper?.startWait?.(false, up);
  }
  if (answered === null) return null;
  if (refused) return { refused };
  o.writer.out(`  ${o.who} answers after ${Math.round((Date.now() - down) / 1000)} s`);
  return "up";
}

/**
 * A follower's wait for the database after an error databaseUnavailable reads as its outage (SMD-2599): said once,
 * waited out on outageWait's schedule until `check` (a SELECT 1) answers, and said again — true; false when `wake`
 * ended the wait. A check the database refuses otherwise is thrown, the run's end. `firstLine`: the error's first
 * line alone in the line (re-embed's).
 */
export async function waitForDatabase(e: unknown, o: {
  check: () => Promise<unknown>;
  wake: AbortSignal;
  writer: FollowerWriter;
  firstLine?: boolean;
  /** db/lease.ts's sleepUnless; the suite's own, to run the schedule without the wall clock. */
  sleep?: (ms: number, wake: AbortSignal) => Promise<void>;
}): Promise<boolean> {
  const down = Date.now();
  const message = (e as Error).message;
  o.writer.err(`  the database is not answering (${o.firstLine ? message.split("\n")[0] : message}) — the follower waits for it, checking after ${OUTAGE_MS.first / 1000} s and then twice as long each time, up to ${OUTAGE_MS.max / 60_000} min`);
  if (!(await waitOut({ check: o.check, outage: databaseUnavailable, wake: o.wake, sleep: o.sleep }))) return false;
  o.writer.out(`  the database answers again after ${Math.round((Date.now() - down) / 1000)} s; polling resumes`);
  return true;
}

/**
 * A follower's pass, which a database outage does not end (SMD-2599; extract's and consolidate's): an error
 * databaseUnavailable reads as the database not answering is waited out (waitForDatabase), and the pass runs again at
 * once, so its counts are read — or a stop ends the wait, and the counts are null. `afterPass` runs after a pass that
 * returns, inside the same catch: the worker's wait for its provider. Any other error ends the run, and with `follow`
 * false a database outage too, as a run without --follow always ended.
 */
export async function followedPass<C>(o: {
  pass: () => Promise<C>;
  afterPass: () => Promise<void>;
  follow: boolean;
  check: () => Promise<unknown>;
  wake: AbortSignal;
  writer: FollowerWriter;
  /** db/lease.ts's sleepUnless; the suite's own, to run the schedule without the wall clock. */
  sleep?: (ms: number, wake: AbortSignal) => Promise<void>;
}): Promise<C | null> {
  for (;;) {
    try {
      const c = await o.pass();
      await o.afterPass();
      return c;
    } catch (e) {
      if (!o.follow || !databaseUnavailable(e)) throw e;
      if (!(await waitForDatabase(e, o))) return null;
    }
  }
}

/** The parenthesis an outage's line adds when its schedule carries on from the last one's. */
const CARRIED_NOTE = " (back within a minute and a poll of its last answer, no thought settled since, so the last wait's schedule goes on)";
/** The same for a follower that pauses before an outage (extract's, consolidate's): its window takes in the pauses. */
const CARRIED_NOTE_PAUSED = " (back within a minute and a poll of its last answer, its pauses aside, nothing got past it since, so the last wait's schedule goes on)";

/**
 * A follower's wait for its provider after a pass a worker halted on the provider's outage (SMD-2599; one copy for
 * extract, consolidate and re-embed, SMD-2636 PR 2, on re-embed's rules, SMD-2679 PR 4a-2b): said, and stamped on the
 * caller's row through `stamper.providerWait` while it lasts (SMD-2905) — with whether the outage is a thought's doing
 * (`byThought`), which the sleep scheduler reads for re-embed (SMD-4254) — and probed on outageWait's schedule until a
 * probe settles — anything but out or missing.
 * - **The schedule carries** (ProviderOutage.resumeFrom): a wait beginning within a minute and a poll of the last
 *   one's answer — and the pauses, for a follower that spends them before an outage begins (`pausesBefore`: extract's,
 *   consolidate's; TRANSIENT_PAUSES_MS read as it runs) — `settled()` unmoved since (nothing got past the provider),
 *   goes on from the last one's step, so a limit the probe passes and no work gets past waits longer each time, to the
 *   cap. The window runs from the last answer to this wait's start, after the pass: a call another worker had in
 *   flight, which the outage does not abort, or a wait at the admit gate can take it past, and such a call usually
 *   answers and moves `settled()` anyway; an outage that begins with a timeout comes at least the call's timeout and
 *   the probe's after the last answer, past the window unless --timeout is short or the poll long.
 * - **A fixed interval** (`fixedProbeMs`, the sleep scheduler's re-embed alone, SMD-4254): an outage that is a
 *   thought's doing as the wait begins is probed every `fixedProbeMs` from the wait's start — no doubling, nothing
 *   carried from the last wait, and nothing carried to the next (it ends at step 0). The scheduler leaves such a wait
 *   running up to a bound and caps a period's such waits, and a schedule carried across an isolation's waits (5, 15,
 *   35, 75, 155 s) passed the bound on a provider back within a minute of each crash. Any other outage keeps the
 *   schedule and its carry, as does every wait of a follower run by hand, extract's and consolidate's.
 * - **Answered:** the outage ends at the step reached and the settled count (`outage.end`), said; the caller polls
 *   again at once.
 * - **Refused** — what the caller's probe reads so: a chat probe's 401, 402, 403 or 404, or a redirect (probeChat;
 *   SMD-2908), the tier's any other 4xx or a redirect (probeTier), re-embed's any error neither down nor missing (embedProbe). A key revoked, credit run out,
 *   the base URL gone while it was away, or a proxy answering 404 before its route is back — the request's, not the
 *   provider back: said, in the tier's name when its probe met it, and returned with whether it did, for the
 *   caller's follower to stop on, exit 2, nothing marked failed.
 * - **Stopped:** null, a stop ending the wait.
 */
export async function waitOutProvider(o: {
  /** The provider in the lines: "the provider", "the embedding provider". */
  who: string;
  /** What each probe calls, as the line says it: "m at b for one token". */
  calls: string;
  outage: ProviderOutage;
  probe: (wake: AbortSignal) => Promise<Probe>;
  /** The caller's count of work that got past the provider, counted only up (each worker's docblock says what it counts). */
  settled: () => number;
  /** The follower's poll, in seconds: the carry's window is a minute and one of these. */
  pollS: number;
  /** The follower spends TRANSIENT_PAUSES_MS before an outage begins: the window takes them in, and the line says so (CARRIED_NOTE_PAUSED). */
  pausesBefore?: boolean;
  wake: AbortSignal;
  writer: FollowerWriter;
  /** Its providerWait hears, as the wait begins, whether the outage is a thought's doing (ProviderOutage's byThought, SMD-4254): the sleep scheduler's per-pass stamper reads it. */
  stamper?: { providerWait?: (on: boolean, byThought?: boolean, answered?: boolean) => Promise<void> | void } | null;
  /** db/lease.ts's sleepUnless; the suite's own, to run the schedule without the wall clock. */
  sleep?: (ms: number, wake: AbortSignal) => Promise<void>;
  /**
   * The probe's fixed interval, in ms, for an outage that is a thought's doing as the wait begins (ProviderOutage's
   * byThought): no doubling and no carry (SMD-4254). The sleep scheduler's re-embed alone passes it (ReembedOptions'
   * thoughtProbeMs); left out, every outage keeps outageWait's schedule.
   */
  fixedProbeMs?: number;
}): Promise<"answered" | { refused: string; tier?: true } | null> {
  const down = Date.now();
  const windowMs = 60_000 + o.pollS * 1000 + (o.pausesBefore ? TRANSIENT_PAUSES_MS.reduce((a, b) => a + b, 0) : 0);
  // Read once, as the wait begins, as providerWait hears it: a thought's outage under the scheduler starts afresh.
  const byThought = o.outage.byThought;
  const fixed = byThought ? o.fixedProbeMs : undefined;
  const from = fixed !== undefined ? 0 : o.outage.resumeFrom(o.settled(), windowMs);
  const schedule = fixed !== undefined ? `every ${fixed / 1000} s, an outage that made a thought a suspect`
    : outageWait(from) >= OUTAGE_MS.max
    ? `every ${OUTAGE_MS.max / 60_000} min`
    : `after ${outageWait(from) / 1000} s and then twice as long each time, up to ${OUTAGE_MS.max / 60_000} min`;
  o.writer.err(`  ${o.who} is not answering (${(o.outage.reason ?? "").slice(0, 200)}) — unfinished thoughts are back in the pool, recorded nothing; the follower calls ${o.calls} ${schedule}${from > 0 ? (o.pausesBefore ? CARRIED_NOTE_PAUSED : CARRIED_NOTE) : ""}`);
  await o.stamper?.providerWait?.(true, byThought);
  // Whether a probe got an answer that refused nothing before the wait's end (SMD-5704): said as the wait is unsaid.
  let gotAnswer = false;
  try {
    let step = from;
    const answered = await probeUntil(() => { step++; return o.probe(o.wake); }, o.wake, (p) => !isOut(p), o.sleep, from, fixed);
    if (answered === null) return null;
    gotAnswer = answered.state !== "refused";
    if (answered.state === "refused") {
      o.writer.err(`  ${answered.tier ? "the decision tier" : o.who} answers now, refusing the request itself (${answered.why.slice(0, 160)}) — the follower stops; nothing is marked failed`);
      return answered.tier ? { refused: answered.why, tier: true } : { refused: answered.why };
    }
    // A fixed interval's wait carries nothing to the next: it ends at the schedule's first step (SMD-4254).
    o.outage.end(fixed !== undefined ? 0 : step, o.settled());
    o.writer.out(`  ${o.who} answers again after ${Math.round((Date.now() - down) / 1000)} s; polling resumes`);
    return "answered";
  } finally {
    await o.stamper?.providerWait?.(false, undefined, gotAnswer);
  }
}

/**
 * The workers whose leases could not be returned as they ended — the database not answering — returned at the
 * follower's next pass or poll rather than left to expire (SMD-2599). A follower's only.
 */
export class Unreturned {
  private readonly workers = new Set<string>();
  /** `release` returns one worker's leases: release_claims_for_worker. */
  constructor(private readonly release: (worker: string) => Promise<unknown>) {}

  add(worker: string): void {
    this.workers.add(worker);
  }

  get size(): number {
    return this.workers.size;
  }

  /** Each returned in turn, before a pass's or a poll's pool; the first the database refuses throws, it and the rest kept. */
  async returnAll(): Promise<void> {
    for (const w of this.workers) {
      await this.release(w);
      this.workers.delete(w);
    }
  }

  /** As returnAll, but one the database refuses ends the returns quietly, it and the rest kept for later (re-embed's before its admit gate, SMD-3379 PR 1b-1 review pass 7). */
  async returnWhileAnswered(): Promise<void> {
    for (const w of [...this.workers]) {
      try {
        await this.release(w);
        this.workers.delete(w);
      } catch {
        break;
      }
    }
  }

  /** All at once as the run ends; one line when any could not go, which expire within `ttlS` (review passes 3 and 4). */
  async returnAtEnd(ttlS: number, writer: Pick<FollowerWriter, "err">): Promise<void> {
    if (this.workers.size === 0) return;
    const kept = (await Promise.all([...this.workers].map((w) => this.release(w).then(() => 0, () => 1)))).reduce((a: number, b: number) => a + b, 0);
    if (kept > 0) writer.err(`  ${kept} worker(s)' leases could not be returned as the run ended; they expire within ${ttlS} s`);
  }
}
