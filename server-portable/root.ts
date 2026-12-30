// The process root a serving entry owns (SMD-2284): the environment it reads,
// the one store it builds and closes, and the agent registry over it — moved
// out of index.ts, so the MCP server and the REST core (SMD-2284) each build
// their core over the same wiring rather than two copies of it. Nothing here
// answers a request; each entry registers its routes over these readers.

import { createStore, type ThoughtStore } from "./store.ts";
import { tierProblem, trimmedEnv } from "../db/config.mjs";
import { AgentResolver, cacheTtlFromEnv } from "./agents.ts";
import { setJobSink } from "./jobs.ts";
import { enabledHooks, hookSecrets, loadPlugins, type LoadedHook, type LoadedPlugin } from "./core/plugins.ts";
import { knowTools } from "./telemetry.ts";

/**
 * What env() returns: process.env, trimmed, as initEnv read it the first time
 * it succeeded (serveHere at start-up, or a request's seeding), and not read
 * again. Some knobs listed here are also or only read from process.env where
 * they are used, and see what it holds then: api.ts's start-up reads
 * (OB1_STOP_GRACE and DATABASE_URL among them), OB1_PG_POOL as store-sql.ts
 * opens its pool, OB1_OTEL_TRUST_TRACEPARENT per request. The brain runs on
 * Bun alone (SMD-3152 retired the Workers target, whose secrets arrived on
 * each request), so nothing is read from a request; the seam stays because
 * the REST core seeds through it on every request and the suites stub it.
 */
export type Env = {
  OPENROUTER_API_KEY: string;
  /** Named, scoped, hashed keys: `name:scope:sha256` entries. Preferred. */
  MCP_ACCESS_KEYS?: string;
  /** Legacy single raw key — full write access. See auth.ts. */
  MCP_ACCESS_KEY?: string;
  /** The data layer: "sql", the only one, or unset; "postgrest" is refused (SMD-3152). */
  OB1_STORE?: string;
  /** The SQL store's connection string — required. */
  DATABASE_URL?: string;
  /**
   * The SQL store's connection pool size; default 10. Read from the process's
   * environment by store-sql.ts as the pool opens.
   */
  OB1_PG_POOL?: string;
  /**
   * The platform's grace period for a stop, in seconds; the server drains for
   * 2 s less (shutdown.ts). Default 10, Docker's. Read once, at start-up, from
   * the process's environment: the handlers go in before the first request
   * seeds the rest.
   */
  OB1_STOP_GRACE?: string;
  /**
   * The one IP address the serving entry listens on (auth.ts listenHostFrom,
   * SMD-3323); unset, every address (`::` too; `0.0.0.0` every IPv4 one). A
   * suite's children are given 127.0.0.1. Read once, at start-up, by api.ts and
   * mcp-server/index.ts; a value that is no IP address, a link-local IPv6 one,
   * or one this host does not have, stops either before it serves, exit 2.
   * Never forwarded by compose: a container is reached on the mesh, so it
   * listens on every address.
   */
  OB1_LISTEN_HOST?: string;
  /**
   * The REST core's run listener (SMD-5670, run-listener.ts): a name this
   * container answers to on the `runs` network, or an IP address, where a
   * second listener serves run calls alone, the calls n8n makes for a run.
   * The main listener refuses them. Unset or blank, no run listener (compose
   * puts its default in for a blank). A name that does not resolve, or
   * resolves to no address of this host's, to addresses on more than one of
   * its interfaces, or to several on one with no one IPv4 address among them,
   * stops the server before it serves, exit 2; on one interface with IPv6 on,
   * its IPv4 address is taken. compose sets it to `run.ob1.internal`, the
   * REST core's alias on `runs` alone.
   */
  OB1_RUN_LISTEN_HOST?: string;
  /**
   * The run listener's port (SMD-5670): 8001 where unset or blank. One that is
   * no port, or the main listener's PORT, stops the server before it serves,
   * exit 2.
   */
  OB1_RUN_PORT?: string;
  /**
   * Seconds between the vector mender's ticks (core/mend.ts, SMD-2889): the
   * REST core gives the thoughts saved without a vector theirs once the
   * provider answers and the egress gate allows. Whole seconds from 1 to
   * 86400, `0` or `off` for none; 60 unless set, and a value that does not
   * read is the default, said. Read once, at start-up, from the process's
   * environment, by api.ts, whose menders (one a process) take turns under
   * the store's leader lock.
   */
  OB1_VECTOR_MEND_INTERVAL?: string;
  /**
   * Days a closed run's row is kept (SMD-5501 PR 2, core/run-sweep.ts): whole days from 1 to 3650; 7 unless set. A
   * value that does not read deletes nothing, said. Read once, at start-up, from the process's environment, by
   * api.ts, whose run sweep deletes the closed runs past it (migration 180's prune_coordinator_runs) two seconds
   * after it starts and hourly after. An open run's row is never deleted: the sweep closes it at its deadline first.
   */
  OB1_RUN_RETENTION_DAYS?: string;
  /**
   * Background calls' share of each model server's slots (SMD-3379 PR 2b-1,
   * slots.ts): types with per-model overrides, `chat=1,embed=2,decide=1`, held
   * across the brain's processes by advisory locks: each slot held, and one
   * waiting call per share and process, costs a connection of its own; a live
   * call takes none. Merged over the defaults a local model server's calls are
   * held to (PR 2b-2b: chat and embed OB1_MODEL_SLOTS less one, decide one),
   * its own shares holding every endpoint; `off`, none held; a value that does
   * not parse is said, and the defaults stay.
   */
  OB1_BACKGROUND_SLOTS?: string;
  /**
   * Set by the coordinator alone, to `ipc`, in the environment of each pass it
   * starts with a channel to its slot relay (SMD-3379 PR 3b-1): the pass's
   * model calls then ask the host's slot broker through it, their own shares
   * (OB1_BACKGROUND_SLOTS) where it says so. Never set by hand, and not
   * forwarded by compose: the api has no channel.
   */
  OB1_SLOT_RELAY?: string;
  /**
   * The api's key to the coordinator's slot relay (SMD-3379 PR 3b-2): set, the
   * api asks the host's slot broker for each model call through the
   * coordinator, over a WebSocket on the brain's network, proved with this
   * key; the coordinator, which reads the same, listens for it once its broker
   * is named (OB1_SLOT_BROKER_URL and _KEY) and hands it to no pass. 16
   * printable ASCII characters at least. Unset, the api's calls keep their
   * own shares.
   */
  OB1_SLOT_RELAY_KEY?: string;
  /**
   * Where the api dials the coordinator's slot relay:
   * ws://coordinator:8096/v1/relay unless set — a checkout's api, or a test's,
   * sets it. Not forwarded by compose.
   */
  OB1_SLOT_RELAY_URL?: string;
  /**
   * A local model server's parallel calls per model (SMD-3379 PR 2b-2b), 1 to
   * 16: compose hands the bundled Ollama the same as OLLAMA_NUM_PARALLEL, and
   * the background slots' defaults leave one of them for live calls (a server
   * of one leaves none, which preflight warns of). Unset, 4: a host Ollama's
   * own OLLAMA_NUM_PARALLEL (1 unset in current releases) is raised to match,
   * and two brains on one server each take their share of it.
   */
  OB1_MODEL_SLOTS?: string;
  /**
   * Seconds between re-probes of a local embedding provider that does not
   * answer (provider-health.ts, SMD-2890): whole seconds from 1 to 3600, `0`
   * or `off` for the start's probe alone; 15 unless set, and a value that
   * does not read is the default, said. Read once, at start-up, from the
   * process's environment, by api.ts.
   */
  OB1_PROVIDER_REPROBE_INTERVAL?: string;
  /**
   * `1` continues a caller's W3C `traceparent` (telemetry.ts, SMD-1849 PR 2b),
   * for a deployment whose proxy sets it; unset, a request starts its own
   * trace and links the caller's. Read per request from the process's
   * environment, beside the OTEL_* variables the SDK reads.
   */
  OB1_OTEL_TRUST_TRACEPARENT?: string;
  /**
   * The opt-in trigram index. The migrator builds it; in the server's process
   * db/config.mjs reads it (TRGM_INDEX), which preflight/schema/plan.ts imports
   * to tell the setting and the database apart. Declared here because this
   * block is the one list of what the container's process reads — check 14
   * holds deploy/compose.yaml to it (SMD-1843).
   */
  OB1_TRGM_INDEX?: string;
  /** Must match the width of thoughts.embedding — see db/config.mjs. */
  OB1_EMBEDDING_DIM?: string;
  OB1_EMBEDDING_MODEL?: string;
  /**
   * "on" to send the OpenAI `dimensions` parameter, asking the provider to return
   * OB1_EMBEDDING_DIM numbers instead of the model's native width. Off by default;
   * only safe for models trained for Matryoshka truncation.
   */
  OB1_EMBEDDING_DIMENSIONS?: string;
  /**
   * Chunking for captures too long to embed in one provider call. Tokens per
   * window and overlap between windows; see chunk.ts. Unset, the length a
   * capture is windowed above and the window size are derived from the
   * embedding model's measured window (db/config.mjs, KNOWN_MODEL_WINDOW; 1200
   * and 1200 for a model it does not know) and preflight prints the rule and
   * where it came from.
   */
  OB1_CHUNK_TOKENS?: string;
  OB1_CHUNK_OVERLAP?: string;
  /** "on" to generate a situating blurb per chunk before embedding it. Off by
   *  default, and measured off — see db/config.mjs and evals/eval-contextual.ts. */
  OB1_CHUNK_CONTEXT?: string;
  /**
   * Estimated tokens of thought text per entity-extraction call
   * (db/extract-entities.ts; SMD-1879). Unset, derived from the METADATA
   * model's served context (db/extract-config.mjs, KNOWN_CHAT_MODEL_WINDOW) and
   * never above entities.ts's measured default. The server never extracts;
   * preflight, which runs in this container, prints the rule and where it came
   * from.
   */
  OB1_EXTRACT_CHUNK_TOKENS?: string;
  /**
   * The most windows one thought is extracted in (SMD-2240); a longer one is
   * extracted over its first this many and recorded with a caveat. Unset:
   * db/extract-config.mjs's EXTRACT_MAX_WINDOWS, 24. Read here only by
   * preflight, for the same reason as the window above.
   */
  OB1_EXTRACT_MAX_WINDOWS?: string;
  /**
   * The larger local model a runaway extraction call escalates to instead of the
   * penalised same-model retry (SMD-2000). Read here only by preflight, which
   * names it on the extraction window row and probes it with --deep; the server
   * never extracts. Unset (or equal to the metadata model): the retry is unchanged.
   */
  OB1_EXTRACT_ESCALATE_MODEL?: string;
  /**
   * "on" to record the opt-in query log (migration 034, SMD-1295): one row per
   * search and one per follow-up fetch/edit/delete of a returned id — or, since
   * SMD-1719, per id a write cited as its source — so a
   * retrieval change can be replayed against real use (evals/eval-replay.ts).
   * Off by default — anything but "on" writes nothing. Personal data at rest
   * (every query typed); see SETUP.md. The write is best-effort and never fails
   * a search; prune_query_log() enforces the retention window below.
   */
  OB1_QUERY_LOG?: string;
  /** Days query_log rows are kept by prune_query_log(); default 30. See db/config.mjs. */
  OB1_QUERY_LOG_RETENTION_DAYS?: string;
  /** Whole days a pending supersession proposal may wait before preflight's proposals row warns; default 7 (SMD-2680). */
  OB1_PROPOSALS_WARN_DAYS?: string;
  /**
   * Which pipeline tier this server runs as (SMD-1806): stable | canary |
   * working. Stamped onto every query_log row the server writes, so the canary
   * — which replays stable's log — can tell a stable-written row from its own.
   * Unset is a plain brain (the row's tier is NULL); the tiers are one corpus
   * read through three schemas with one writer per tier. Read here as well as by
   * db/ingest-records.ts (which stamps ob1_config.tier) and preflight's `tier`.
   */
  OB1_TIER?: string;
  /**
   * The commit the image was built from — baked by server-portable/Dockerfile
   * from its OB1_GIT_SHA build arg, never forwarded at runtime (compose passes
   * the build arg; check 14 excuses the forward). Reported by brain_info and
   * the keyed /health body (SMD-2041); unset reads as `unknown`.
   */
  OB1_GIT_SHA?: string;
  /** Model for metadata extraction. No schema dependency — safe to change anytime. */
  OB1_METADATA_MODEL?: string;
  /** The supersession judge's model (db/consolidate.ts), when it is not OB1_METADATA_MODEL; the server never judges, but embed.ts reads one Env (SMD-1901). */
  OB1_JUDGE_MODEL?: string;
  /**
   * Consolidation's decide mode (SMD-3115): the typed-decision tier's model that gives each verdict, the judge's
   * model then writing only the proposals it calls. Unset, the judge decides. The server never judges; preflight
   * reads it to name the pass key and to check the tier serves it.
   */
  OB1_CONSOLIDATE_DECIDER?: string;
  /**
   * Decide mode's own tier (a tier per caller, SMD-3326): where it is served, and 1/on when that endpoint is on this
   * box. Unset, decide mode asks the shared tier at OB1_JEV_BASE_URL. Preflight reads them to check that tier.
   */
  OB1_CONSOLIDATE_DECIDER_URL?: string;
  OB1_CONSOLIDATE_DECIDER_LOCAL?: string;
  /**
   * The typed-decision tier (jev.ts, SMD-2050): where it is served, the model
   * the caller expects, and 1/on when that endpoint is on this box (declared,
   * as OB1_LLM_LOCAL is). The REST core's capture asks it for a thought's genre
   * (SMD-2323); preflight, which runs in this container, checks the tier when
   * OB1_JEV_BASE_URL is set.
   */
  OB1_JEV_BASE_URL?: string;
  OB1_JEV_MODEL?: string;
  OB1_JEV_LOCAL?: string;
  /** Sampling temperature for extraction. Defaults to 0 — metadata.ts's extractMetadata says why; embed.ts's resolveEmbedConfig owns the default. */
  OB1_METADATA_TEMPERATURE?: string;
  /**
   * Whether a thinking model reasons before extracting. Unset, off/false/0: no
   * reasoning pass (`reasoning_effort: none`); on/true/1: the model's default
   * effort; any other word (low, medium, high) is sent as the effort. See
   * embed.ts reasoningFields.
   */
  OB1_METADATA_REASONING?: string;
  /**
   * The same for the subject question alone (`--subjects`, SMD-3306), but on
   * when unset: off/false/0 (or none) asks it with no reasoning pass. Turning
   * it on asks again about every subject a model found with it off.
   */
  OB1_SUBJECT_REASONING?: string;
  /**
   * `off` keeps re-tag out of the sleep scheduler (SMD-2298 PR 4b-3): the coordinator hands it to sleep.ts as --retag;
   * the server reads it for preflight's sleep, workers and retag pass rows, which say what a scheduler started under it
   * does (PR 4b-4). Unset, re-tag runs in the periods.
   */
  OB1_SLEEP_RETAG?: string;
  /**
   * 1/on/true/yes: a capture asks the metadata model for the priority and due
   * time its text states, in one more call beside the tags', and states them
   * inferred (tier 4) on the thought or the items it proposed (SMD-3670). Off
   * when unset; no ranking counts an inferred statement until its bar clears.
   */
  OB1_INFER_PRIORITY?: string;
  /** Any OpenAI-compatible base URL. Point it at Ollama for a fully local brain. Embeddings, and chat unless OB1_CHAT_BASE_URL says otherwise. */
  OB1_LLM_BASE_URL?: string;
  /** Preferred over OPENROUTER_API_KEY. Not needed for a loopback endpoint. */
  OB1_LLM_API_KEY?: string;
  /** Where the chat calls (metadata, blurbs, the judge) go when it is not OB1_LLM_BASE_URL — see embed.ts resolveProviderEndpoints (SMD-1902). */
  OB1_CHAT_BASE_URL?: string;
  /** The chat endpoint's own credential; a different chat endpoint never inherits OB1_LLM_API_KEY. */
  OB1_CHAT_API_KEY?: string;
  /**
   * 1/on: the endpoint OB1_LLM_BASE_URL names is on this machine or its
   * private network, so the egress gate does not apply to it (SMD-1903).
   * Declared, never guessed from the address — a loopback URL with this unset
   * is remote to the gate.
   */
  OB1_LLM_LOCAL?: string;
  /** Likewise for OB1_CHAT_BASE_URL; a chat endpoint at the same base is the same box, declared by either knob. */
  OB1_CHAT_LOCAL?: string;
  /**
   * What may leave the box for an endpoint not declared local: deny (the
   * default — only what an OB1_EGRESS_ALLOW term names), allow (everything
   * but what an OB1_EGRESS_DENY term names) or off. See egress.ts.
   */
  OB1_EGRESS_POLICY?: string;
  /** Comma-separated unit:value terms (actor, source, type, topic, marker, plugin) read under deny. */
  OB1_EGRESS_ALLOW?: string;
  /** The same, read under allow. */
  OB1_EGRESS_DENY?: string;
  /** Seconds a single provider call — embedding, blurb or metadata extraction — may take. Default 120 — see embed.ts. */
  OB1_LLM_TIMEOUT?: string;
  OPEN_BRAIN_CITATION_BASE_URL?: string;
  /**
   * How long a resolved agent identity is cached, in milliseconds. Also the
   * delay before ob1_agent_keys.revoked_at takes effect. Default 60000; 0
   * resolves on every request. See agents.ts.
   */
  OB1_AGENT_CACHE_TTL_MS?: string;
  /**
   * The stack's one public origin (SMD-2382): scheme, host and port, no path —
   * `https://`, or `http://` on loopback. The authorization server's issuer is
   * `<origin>/auth`, and this server's public resource `<origin>/mcp`. The
   * server reads it only while COMPOSE_PROFILES names auth (oauth-edge.ts);
   * preflight warns whenever it is set and is not a sound origin.
   */
  OB1_PUBLIC_ORIGIN?: string;
  /**
   * deploy/.env's compose profiles, forwarded so this server knows whether the
   * stack is configured for OAuth — `auth` among them (ADR decision 16). A
   * profile cannot set another service's environment, so compose passes the
   * list itself, as it does to the authorization server.
   */
  COMPOSE_PROFILES?: string;
  /**
   * The plugins this brain runs (SMD-2310): comma-separated names from
   * plugins/registry.ts. Unset, none. A name that is no plugin refuses to
   * start — preflight first, then the entry (plugins.ts).
   */
  OB1_PLUGINS?: string;
  /**
   * The secret each plugin's login role's password is derived from
   * (`ob1_plugins_<name>`, SMD-2310, SMD-2756): the migrator makes each role
   * with its password, and the servers' plugin pools log in with it.
   * Required while an enabled plugin keeps tables.
   */
  OB1_PLUGIN_DB_PASSWORD?: string;
  /**
   * The plugins whose webhooks the REST core serves at /hooks/<plugin>/<name>
   * (SMD-2310), comma-separated, each enabled in OB1_PLUGINS. Unset, none —
   * and the proxy reaches /hooks only with deploy/compose.hooks-public.yaml.
   */
  OB1_HOOKS?: string;
  /** Each webhook plugin's secret, `plugin=secret` pairs separated by spaces: what its handler verifies a delivery against. */
  OB1_HOOK_SECRETS?: string;
};

let ENV: Env | null = null;

export function initEnv(): void {
  if (ENV) return;
  // Trimmed once here, for every knob: a quoted `"sk-abc "` in deploy/.env
  // reaches the provider as the key, not the key and a space (SMD-1843).
  // trimmedEnv copies, so process.env itself is left as it was.
  const candidate = trimmedEnv(process.env) as Env;
  // A wrong OB1_TIER (e.g. "Stable", "prod") fails migration 045's
  // query_log.tier CHECK, and the best-effort log write swallows the error —
  // silently dropping every query_log row and emptying SMD-1806's canary
  // replay. Refuse it here, at the one place the env is frozen, rather than
  // lean on the DB CHECK. The container also gates it earlier (preflight, the
  // entrypoint's first command); this covers any direct `bun api.ts`
  // (SMD-1953).
  //
  // Validate BEFORE assigning ENV: the `if (ENV) return` above means a value
  // assigned here sticks, so throwing after assignment would fire on the first
  // call and then let every later call skip the guard — the bad tier would reach
  // the log write on the second request. Leaving ENV null on a bad value makes
  // every call re-run and re-throw.
  const tierIssue = tierProblem(candidate.OB1_TIER);
  if (tierIssue) throw new Error(tierIssue);
  ENV = candidate;
}

export function env(): Env {
  if (!ENV) throw new Error("env accessed before initEnv() — is the seeding middleware registered?");
  return ENV;
}

/**
 * The server this process serves as, by its door (`open-brain-api`, the REST
 * core; `open-brain` was the MCP server index.ts until SMD-2287 PR 6b): set by
 * the entry module Bun runs, before any request, and never by a suite that
 * imports one. The store's first build reads it to wire the durable job store
 * (below) for that server alone — its jobs carry the name, and its reconcile
 * touches only those and the retired doors' (migration 078, SMD-2284).
 */
let serving: string | null = null;
/** Doors no server serves any more, whose live jobs the serving one reconciles as its own (serveHere's `retired`). */
let retiredDoors: readonly string[] = [];
/**
 * `retired` names doors no server starts under any more, whose jobs a stopped
 * server left live: the REST core takes in `open-brain`, the MCP server
 * index.ts was until SMD-2287 PR 6b, so a stack upgraded with one in flight
 * gets a terminal answer for it, not a running job no process runs.
 */
export function serveHere(door: string, retired: readonly string[] = []): void {
  serving = door;
  retiredDoors = retired;
  // The store built now, not at the first keyed request, so the reconcile of
  // this server's jobs a prior run left live happens at start-up: an internal
  // REST core may wait long for its first caller, and meanwhile the other
  // server's polls would read those dead jobs as running (SMD-2284 PR 3
  // review pass 1). A store that fails to build here fails again, and says
  // so, at the first request.
  initEnv();
  // A name in OB1_PLUGINS or OB1_HOOKS that is no plugin, or a malformed
  // OB1_HOOK_SECRETS, stops the server here, not at its first request (SMD-2310).
  plugins();
  hooks();
  void db().catch(() => {});
}

// Built once, on first use.
let _store: Promise<ThoughtStore> | null = null;
let jobStoreWired = false;
export function db(): Promise<ThoughtStore> {
  if (!_store) {
    _store = createStore(env());
    // Once, in the process that serves (serveHere) and the moment the store is
    // first built (env() is seeded by then): wire the durable job store (SMD-2318) and reconcile jobs a
    // prior process left running — a clean stop's `lost` write that did not land,
    // or a hard crash — so a poll after the restart sees a terminal answer, not a
    // live job with no runner. Detached and best-effort: the handle routes never
    // gate on it, the SQL store returns a sink, and a store that fails to build
    // leaves the registry in-memory. A suite drives the sink itself (it holds the store).
    const door = serving;
    if (door !== null && !jobStoreWired) {
      jobStoreWired = true;
      void _store.then(async (store) => {
        const s = store.jobSink(door);
        if (!s) return;
        // Reconcile BEFORE wiring the sink: only after setJobSink does a job of
        // this process get persisted as running, so running the reconcile first
        // means it can only touch a prior process's rows — never a job this
        // process just started (which would race the reconcile's UPDATE and be
        // wrongly cut to lost).
        let lost = await s.reconcileRunningLost();
        // A retired door's rows, before the sink too: no process of this one can have started them. Each on its own,
        // so one that cannot be read leaves this server's sink wired (review pass 6b·1), said.
        for (const retired of retiredDoors) {
          try {
            lost += (await store.jobSink(retired)?.reconcileRunningLost()) ?? 0;
          } catch (err) {
            console.warn(`startup could not reconcile the retired door ${retired}'s jobs: ${(err as Error).message}`);
          }
        }
        setJobSink(s);
        if (lost > 0) console.warn(`startup reconciled ${lost} job${lost === 1 ? "" : "s"} left running by a prior process: marked lost (SMD-2318)`);
      }).catch(() => { /* no durable store: the registry stays in-memory */ });
    }
  }
  return _store;
}

/**
 * The stop's close: the pool the store opened — at a serving entry's start
 * (serveHere), or at the first request where nothing called that — while a
 * store that failed to build has none. True when a SQL pool was closed. Beside db(), so the
 * store is named in these two bodies alone (check 25).
 */
export function closeStore(): Promise<boolean> {
  return _store ? _store.then(async (s) => { await s.close(); return true; }, () => false) : Promise.resolve(false);
}

// Built on first use, for the same reason as the store: reading env() at module
// scope runs before initEnv() has seeded it.
let _agents: AgentResolver | null = null;
export function agents(): AgentResolver {
  if (!_agents) _agents = new AgentResolver(cacheTtlFromEnv(env().OB1_AGENT_CACHE_TTL_MS), Date.now);
  return _agents;
}

// The enabled plugins (SMD-2310), read once from the seeded environment: both
// entries serve the same set, and a serving entry asks at its start so a name
// that is no plugin stops it there rather than at its first request. Their
// tool names join the core's in the request line (telemetry.ts).
let _plugins: LoadedPlugin[] | null = null;
export function plugins(): LoadedPlugin[] {
  if (!_plugins) {
    _plugins = loadPlugins(env().OB1_PLUGINS);
    knowTools(_plugins.flatMap((p) => p.operations.map((op) => op.tool)));
  }
  return _plugins;
}

// The webhooks the REST core serves and their secrets (SMD-2310), read once
// like the plugins: a name in OB1_HOOKS that is no enabled plugin with a
// webhook, or a malformed OB1_HOOK_SECRETS, stops the server at its start.
let _hooks: { hooks: LoadedHook[]; secrets: Map<string, string> } | null = null;
export function hooks(): { hooks: LoadedHook[]; secrets: Map<string, string> } {
  if (!_hooks) {
    const { secrets, problem } = hookSecrets(env().OB1_HOOK_SECRETS);
    if (problem) throw new Error(problem);
    _hooks = { hooks: enabledHooks(plugins(), env().OB1_HOOKS), secrets };
  }
  return _hooks;
}
