/**
 * preflight/context.ts — what every preflight check reads (SMD-4720): the
 * report its rows are added to, and the settings resolved once from the
 * environment the server will read.
 *
 * preflight.ts builds one context and hands it to each check module in the
 * report's order. A check whose result later rows read returns it: the access
 * keys' records (access-keys.ts), the connection string (database-url.ts), the
 * store (data-layer.ts), which preflight.ts closes after the direct-connection
 * block. data-layer.ts is also handed the connection string and whether a
 * configuration row failed, and tier.ts the report's rows so far, to read its
 * own tier row. A module reads the context, those arguments and its own
 * imports, so a suite can run one in-process over a context of its own
 * (newReport, resolveSettings). One exception: local-endpoint.ts reads the
 * proxy variables from process.env, as Bun's fetch does, and whether it runs in
 * a container.
 */

import { storeKind } from "../store.ts";
import { resolveEmbedConfig } from "../embed.ts";
import { mendIntervalFrom } from "../core/mend.ts";
import { runRetentionFrom } from "../core/run-sweep.ts";
import { reprobeIntervalFrom } from "../provider-health.ts";
import { isLocalHostname, LOCAL_PROVIDER_SERVICES, trimmedEnv } from "../../db/config.mjs";

export type Status = "ok" | "fail" | "warn" | "skip";
export type Check = { name: string; status: Status; detail: string; fix?: string };
/** Adds one row to the report, in the order the rows are added. */
export type Add = (name: string, status: Status, detail: string, fix?: string) => void;
/** An environment record. resolveSettings trims it, as the server trims its own (db/config.mjs's trimmedEnv). */
export type Env = Record<string, string | undefined>;

/** A report with no rows yet, and the one way to add one. */
export function newReport(): { results: Check[]; add: Add } {
  const results: Check[] = [];
  const add: Add = (name, status, detail, fix) => {
    results.push({ name, status, detail, fix });
  };
  return { results, add };
}

/** The settings each check reads, resolved once (resolveSettings). */
export type Settings = ReturnType<typeof resolveSettings>;
/** What a check module's `check` is handed: the settings, the report's `add`, and whether this run is --deep. */
export type Context = Settings & { add: Add; deep: boolean };

/**
 * Whether an endpoint's NAME is local: a loopback or private-network address,
 * the host aliases, the compose service name — Ollama, LM Studio, vLLM on the
 * same host or compose network. The egress row's hint for a local name not
 * declared reads it alone; the credential rule below reads it beside the
 * declaration.
 */
export function isLocalEndpoint(url: string): boolean {
  try {
    return isLocalHostname(new URL(url).hostname, [...LOCAL_PROVIDER_SERVICES]); // the compose service name, from the contract
  } catch {
    return false;
  }
}

/**
 * The settings every check reads, resolved once from an environment, trimmed
 * here as the server trims its own (trimmedEnv; trimming twice changes nothing,
 * so the environment preflight.ts trims reads the same).
 */
export function resolveSettings(raw: Env) {
  const env = trimmedEnv(raw);
  const store = storeKind(env);
  /**
   * embed.ts's resolved configuration: the source of the models, the width,
   * the endpoints and the egress policy below.
   *
   * The two chat models by embed.ts's rule, the one the extractor and the judge
   * run by: the judge's is OB1_JUDGE_MODEL, else the metadata model (SMD-1901).
   * Resolved here rather than copied, so the row, the pass remedy and the --deep
   * probe cannot name a model the worker would not use.
   */
  const resolvedEmbed = resolveEmbedConfig(env);
  const { metadataModel: metaModel, judgeModel, egress } = resolvedEmbed;
  // The embedding model and width as embed.ts's resolveEmbedConfig reads them,
  // so the gate judges the values the server will use. preflight once
  // hardcoded the defaults, and they went stale the moment the defaults
  // changed: it validated openai/text-embedding-3-small @ 1536 while the server
  // ran qwen3-embedding:4b @ 1024 — a gate checking a configuration that was
  // never going to run. It was invisible in the container only because compose
  // sets both explicitly. Until SMD-4720 preflight read them a second time.
  const { embeddingModel: embModel, embeddingDim: embDim } = resolvedEmbed;
  /**
   * The two endpoints, by embed.ts's rule — the one the server dials by — so the
   * report's rows print what a capture will do, not a second opinion of it. Until
   * SMD-1902 there was one base and one key, which preflight.ts resolved a
   * second time. Taken from the resolved configuration, not resolved again
   * (SMD-4720): a shared endpoint is one object — chatEndpoint is embEndpoint,
   * and resolvedEmbed.chat is chatEndpoint — which rows compare by identity.
   */
  const { embeddings: embEndpoint, chat: chatEndpoint } = resolvedEmbed;
  /** Whether the chat knobs name an endpoint of their own; the report then carries a provider and a credential row for it. */
  const chatIsOwn = Boolean(env.OB1_CHAT_BASE_URL || env.OB1_CHAT_API_KEY);
  /**
   * Local for the credential rule, the model provider rows and the probe at
   * start: the name is local (isLocalEndpoint), or the operator declared the
   * endpoint local — its own `local`, as the egress gate reads it (OB1_LLM_LOCAL;
   * OB1_CHAT_LOCAL for a chat endpoint of its own, either knob at a shared base).
   * A union, not a replacement (SMD-2893): an undeclared loopback, host alias or
   * `ollama` reads as before, and a declared endpoint is local under any name — a
   * second Ollama container, a LAN host — so it needs no key and is probed at
   * start, where judging by the name alone failed it "not local" in the same run
   * whose egress row called it declared local. A local endpoint needs no
   * credential; anything else does, and a missing key there is a hard failure.
   */
  const localEmbeddings = embEndpoint.local || isLocalEndpoint(embEndpoint.base);
  const localChat = chatEndpoint.local || isLocalEndpoint(chatEndpoint.base);
  // The servers re-probe an embedding provider that does not answer (SMD-2890).
  const reprobe = reprobeIntervalFrom(env.OB1_PROVIDER_REPROBE_INTERVAL);
  // What the servers do with a capture the egress gate refuses depends on the mender's knob (SMD-2889).
  const mend = mendIntervalFrom(env.OB1_VECTOR_MEND_INTERVAL);
  // How long the REST core's run sweep keeps a closed run's row (SMD-5501 PR 2).
  const runRetention = runRetentionFrom(env.OB1_RUN_RETENTION_DAYS);
  return { env, store, embModel, embDim, resolvedEmbed, metaModel, judgeModel, egress, embEndpoint, chatEndpoint, chatIsOwn, localEmbeddings, localChat, reprobe, mend, runRetention };
}
