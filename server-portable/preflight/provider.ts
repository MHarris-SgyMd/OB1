/**
 * preflight/provider.ts — the model provider rows (SMD-4720): each endpoint, the models and their windows,
 * the judge and decide mode, and each endpoint's credential.
 */

import { DEFAULT_MAX_TOKENS } from "../chunk.ts";
import { shownBase, type ProviderEndpoint } from "../embed.ts";
import { localKnob } from "../egress.ts";
import { resolveDecideTier } from "../jev.ts";
import { consolidatePassKey } from "../consolidate-decide.ts";
import type { Context } from "./context.ts";

// ── Model provider ──────────────────────────────────────────────────────────

export async function check(ctx: Context): Promise<void> {
  const { add, env, embEndpoint, chatEndpoint, chatIsOwn, localEmbeddings, localChat, embModel, embDim, metaModel, judgeModel, resolvedEmbed } = ctx;
  add("model provider", "ok",
      `${shownBase(embEndpoint)} — embeddings${chatIsOwn ? "" : " and chat"}${localEmbeddings ? " (local — no credential needed)" : ""}`);
  if (chatIsOwn) {
    // A second endpoint is a second row, so an operator reading the report sees
    // where each of the two calls goes; unsplit, the one row says "and chat".
    add("chat provider", "ok",
        `${shownBase(chatEndpoint)} — chat${env.OB1_CHAT_BASE_URL ? " (OB1_CHAT_BASE_URL)" : ", the embeddings endpoint with its own credential (OB1_CHAT_API_KEY)"}${localChat ? " (local — no credential needed)" : ""}`);
  }
  {
    const { resolveEmbeddingDimensions } = await import("../../db/config.mjs");
    const truncate = resolveEmbeddingDimensions(env.OB1_EMBEDDING_DIMENSIONS, embDim, embModel);
    add("embedding model", "ok",
        `${embModel} @ ${embDim} dimensions${truncate ? " (requesting truncation)" : ""}`);

    // Fatal contradictions (asking to widen, a dim over the HNSW ceiling) and the
    // non-fatal smell of truncating a model not trained for it. Both come from
    // db/config.mjs so the migration runner and the server cannot disagree.
    const { validateEmbeddingConfig, embeddingConfigWarnings } = await import("../../db/config.mjs");
    for (const p of validateEmbeddingConfig(embDim, embModel, truncate)) {
      add("embedding config", "fail", p, "Fix OB1_EMBEDDING_DIM / OB1_EMBEDDING_MODEL / OB1_EMBEDDING_DIMENSIONS.");
    }
    for (const w of embeddingConfigWarnings(embDim, embModel, truncate)) {
      add("embedding config", "warn", w, "Benchmark it on your own corpus — see evals/README.md.");
    }
  }
  {
    // The window a capture is split at, and where the number came from
    // (SMD-1305). The rule is db/config.mjs's — the call embed.ts makes — so this
    // prints what the server will do, not a second opinion of it. An explicit
    // limit over the model's window is the one configuration that defeats the
    // windows: a window that long is cut silently, which is what they exist to
    // prevent.
    const { resolveChunkTokens, MAX_WHOLE_TOKENS, DEFAULT_MODEL_WINDOW } = await import("../../db/config.mjs");
    const chunk = resolveChunkTokens(env.OB1_CHUNK_TOKENS, embModel, DEFAULT_MAX_TOKENS);
    const windowText = chunk.window !== undefined
      ? `${embModel}'s ${chunk.window}-token window`
      : `${embModel}'s window, which db/config.mjs's KNOWN_MODEL_WINDOW does not list`;
    const rule = `captures over ${chunk.threshold} tokens are windowed at ${chunk.tokens}`;
    /** The most an explicit limit can be and keep the ratio the default keeps under this window. */
    const headroom = chunk.window !== undefined ? Math.floor((chunk.window * DEFAULT_MAX_TOKENS) / DEFAULT_MODEL_WINDOW) : undefined;
    if (chunk.from === "OB1_CHUNK_TOKENS" && chunk.window !== undefined && chunk.tokens > chunk.window) {
      add("chunk window", "warn",
          `OB1_CHUNK_TOKENS=${chunk.tokens} is over ${windowText} — a window that long is cut at ${chunk.window} tokens silently, which is the failure the windows exist to prevent`,
          `Unset OB1_CHUNK_TOKENS to derive the rule from the window, or set it under ${chunk.window}.`);
    } else if (chunk.from === "OB1_CHUNK_TOKENS" && headroom !== undefined && chunk.tokens > headroom) {
      // Under the window but over the headroom the estimate needs: chunk.ts
      // assembled a 1730-token window against a 1200 target on randomised prose
      // before its post-condition, and the estimate itself is a guess — the
      // ratio the constant fixes is the measured margin (second review pass).
      add("chunk window", "warn",
          `OB1_CHUNK_TOKENS=${chunk.tokens} leaves little headroom under ${windowText} — the token count is an estimate, and a window that overshoots is cut at ${chunk.window} tokens silently`,
          `Set OB1_CHUNK_TOKENS at or under ${headroom}, the ratio the default keeps, or unset it.`);
    } else if (chunk.from === "OB1_CHUNK_TOKENS") {
      add("chunk window", "ok", `${rule}, from OB1_CHUNK_TOKENS (${windowText})`);
    } else if (chunk.from === "window") {
      add("chunk window", "ok",
          `${rule}, derived from ${windowText}${chunk.capped ? ` — the threshold capped at ${MAX_WHOLE_TOKENS}, past which the whole vector alone was measured to lose recall, the window at the shipped size, which larger windows were measured not to beat (evals/README.md, SMD-1305)` : ""}`);
    } else {
      add("chunk window", "ok",
          `${rule}, the default for ${windowText} — set OB1_CHUNK_TOKENS if the provider embeds fewer than ${DEFAULT_MODEL_WINDOW} tokens in one request`);
    }
  }
  add("metadata model", "ok", metaModel);
  {
    // The window db/extract-entities.ts extracts a long thought in, and where
    // the number came from (SMD-1879): entities.ts's one sentence, the worker's
    // banner verbatim. An explicit size whose text and answer would not fit the
    // model's served context beside the rules is the one configuration that
    // defeats the windows — the call is truncated or refused, which is what they
    // exist to prevent — so it warns, naming the most that fits.
    const { extractWindowThatFits, extractContextNeeded, EXTRACT_MIN_WINDOW_TOKENS } = await import("../../db/extract-config.mjs");
    const { describeExtractWindow } = await import("../entities.ts");
    // embed.ts's resolved configuration, resolved once in the context (second review pass).
    const extractCfg = resolvedEmbed;
    // The resolver's own arithmetic (first review pass): a copy here omitted the
    // answer floor and the part marker, and recommended a value that requested
    // 280 tokens more than the context.
    const fits = extractCfg.extractModelWindow !== undefined ? extractWindowThatFits(extractCfg.extractModelWindow) : undefined;
    // A context that holds no window is a fact about the model whatever the
    // knob says (third review pass: with the knob set, the branch below
    // recommended a negative size). `unfit` is the resolver's answer for the
    // derived path; the same arithmetic decides the explicit one.
    if (fits !== undefined && fits < EXTRACT_MIN_WINDOW_TOKENS) {
      add("extraction window", "warn",
          `${metaModel}'s ${extractCfg.extractModelWindow}-token served context holds under ${EXTRACT_MIN_WINDOW_TOKENS} tokens of thought text beside the rules and an answer — no window fits it; ${extractCfg.extractChunkTokensUnfit ? `the default ${extractCfg.extractChunkTokens} is in force` : `OB1_EXTRACT_CHUNK_TOKENS=${extractCfg.extractChunkTokens} cannot fit either`} and every extraction call will be truncated or refused`,
          `Serve the model with a larger context (a Modelfile's num_ctx, or the provider's setting), or set OB1_METADATA_MODEL to one that has it.`);
    } else if (extractCfg.extractChunkTokensFrom === "OB1_EXTRACT_CHUNK_TOKENS" && extractCfg.extractChunkTokens < EXTRACT_MIN_WINDOW_TOKENS) {
      // The explicit path had no floor (third review pass): a 1-token window is
      // one model call per word.
      add("extraction window", "warn",
          `OB1_EXTRACT_CHUNK_TOKENS=${extractCfg.extractChunkTokens} is under ${EXTRACT_MIN_WINDOW_TOKENS} tokens — a window that small is one model call per few words of every thought`,
          `Set OB1_EXTRACT_CHUNK_TOKENS at or above ${EXTRACT_MIN_WINDOW_TOKENS}, or unset it to derive the window from the model's context.`);
    } else if (extractCfg.extractChunkTokensFrom === "OB1_EXTRACT_CHUNK_TOKENS" && fits !== undefined && extractCfg.extractChunkTokens > fits) {
      add("extraction window", "warn",
          `OB1_EXTRACT_CHUNK_TOKENS=${extractCfg.extractChunkTokens} — a window that long, its answer budget and the rules do not fit ${metaModel}'s ${extractCfg.extractModelWindow}-token served context; the call is truncated or refused`,
          `Unset OB1_EXTRACT_CHUNK_TOKENS to derive the window from the context, or set it at or under ${fits}.`);
    } else if (extractCfg.extractChunkTokensFrom === "default") {
      add("extraction window", "ok",
          `${describeExtractWindow(extractCfg)} — set OB1_EXTRACT_CHUNK_TOKENS if the model serves fewer than ${extractContextNeeded(extractCfg.extractChunkTokens)} tokens`);
    } else {
      add("extraction window", "ok", describeExtractWindow(extractCfg));
    }
  }
  // The judge's own row, so a report says which model db/consolidate.ts will
  // pool under: the pass key carries the name, and a reader of the consolidate
  // pass row below can match the two.
  add("judge model", "ok", env.OB1_JUDGE_MODEL
      ? `${judgeModel} (OB1_JUDGE_MODEL)${judgeModel === metaModel ? " — the same as the metadata model" : ""}`
      : `${judgeModel} — the metadata model; OB1_JUDGE_MODEL gives the judge its own`);
  // Decide mode (SMD-3115): the tier's model gives the pass's verdict and the judge's model only writes proposals.
  // What it needs is said here; whether the tier answers, and with which model, is the decide tier row's when decide
  // mode has a tier of its own (OB1_CONSOLIDATE_DECIDER_URL, SMD-3326), the jev tier row's when it asks the shared one.
  // A warning, not a failure: the server never judges, and a pass's knob must not stop the server starting (the pass
  // refuses).
  if (resolvedEmbed.decider) {
    const tier = resolveDecideTier(env);
    if (!tier) add("consolidate decide mode", "warn", `OB1_CONSOLIDATE_DECIDER is ${resolvedEmbed.decider} and neither OB1_CONSOLIDATE_DECIDER_URL nor OB1_JEV_BASE_URL is set — db/consolidate.ts refuses to start; capture is unaffected`, `Point OB1_CONSOLIDATE_DECIDER_URL at the typed-decision tier serving ${resolvedEmbed.decider} (jev/h2o/README.md), or unset OB1_CONSOLIDATE_DECIDER for the judge.`);
    else if (!tier.own && tier.cfg.model && tier.cfg.model !== resolvedEmbed.decider) add("consolidate decide mode", "warn", `OB1_JEV_MODEL is ${tier.cfg.model} and OB1_CONSOLIDATE_DECIDER is ${resolvedEmbed.decider} — db/consolidate.ts refuses to start; capture is unaffected`, "Give decide mode a tier of its own (OB1_CONSOLIDATE_DECIDER_URL), or set the two to the same model.");
    else add("consolidate decide mode", "ok", `${resolvedEmbed.decider} gives each verdict through ${tier.own ? "its own tier (OB1_CONSOLIDATE_DECIDER_URL)" : "the shared tier (OB1_JEV_BASE_URL)"}; ${judgeModel} only names the settled parts of the pairs it calls outdates, and a whole-thought proposal where it says a thought falls whole (OB1_CONSOLIDATE_DECIDER, pass key ${consolidatePassKey(resolvedEmbed)})`);
  }

  /**
   * One credential row per endpoint. A hosted endpoint with no key and no
   * userinfo in its base is a hard failure naming the knob that sets one; a
   * local endpoint needs none, and a key sent to one is worth a warning, which
   * userinfo is not: it was put in that URL for that endpoint (SMD-2885). A key
   * beside userinfo is warned of too, since only the key is sent. `unshared`
   * names a key that IS set for the other endpoint and is not sent to this one
   * — embed.ts's rule that a different endpoint gets only its own credential,
   * said where an operator expecting the inherited key would look for it
   * (SMD-1902). `local` is the context's union (localEmbeddings, localChat), and
   * `declareKnob` the knob that declares this endpoint local, named by the row
   * when it did (SMD-2893). The failure's remedy does not offer the declaration:
   * on a hosted base it would pass the row with no key and switch the egress
   * gate off for it; the egress row offers it, beside what it does (review).
   */
  function credentialRow(row: string, at: ProviderEndpoint, local: boolean, declareKnob: string, keyKnob: string, baseKnob: string, unshared?: string): void {
    const aside = unshared ? ` — ${unshared} belongs to the other endpoint and is not sent here` : "";
    // Userinfo in the base is a credential too, sent as Basic — unless a key
    // takes the one Authorization header (embed.ts, SMD-2885).
    if (at.userinfo && !at.key) {
      add(row, "ok", `the user and password in ${baseKnob}, sent as Basic${aside}`);
      return;
    }
    if (at.userinfo) {
      const setKnob = keyKnob.split(" or ").find((k) => env[k]) ?? keyKnob;
      add(row, "warn", `${setKnob} and a user and password in ${baseKnob} are both set — the key is sent as Bearer and the user and password are not sent`,
          `Remove the user and password from ${baseKnob}, or unset ${setKnob} to send them as Basic.`);
    }
    if (!at.key) {
      if (at.local) {
        add(row, "ok", `not required for an endpoint declared local (${declareKnob})${aside}`);
      } else if (local) {
        add(row, "ok", `not required for a local endpoint${aside}`);
      } else {
        add(row, "fail", `no ${keyKnob}, and ${shownBase(at)} is not local${aside}`,
            `Set ${keyKnob}, or point ${baseKnob} at a local provider.`);
      }
      return;
    }
    add(row, "ok", `set (${at.key.length} chars)`);
    if (at.local) {
      // A declaration left over from a local setup beside a hosted base and its
      // key is the case worth the words: the gate does not judge what goes there.
      add(row, "warn", `a key is set but the endpoint is declared local (${declareKnob}) — it will be sent anyway, and the egress gate does not judge what goes there`,
          `Unset the key if this endpoint is on this machine or its private network and needs none; if it is not, unset ${declareKnob} so the gate judges it.`);
    } else if (local) {
      add(row, "warn", "a key is set but the endpoint is local — it will be sent anyway",
          "Unset it to keep local traffic credential-free.");
    }
  }
  /** The knob that declares this endpoint local (egress.ts's localKnob, over this run's two endpoints). */
  const knobFor = (which: "embeddings" | "chat") => localKnob({ embeddings: embEndpoint, chat: chatEndpoint }, which);
  credentialRow("provider credential", embEndpoint, localEmbeddings, knobFor("embeddings"), "OB1_LLM_API_KEY or OPENROUTER_API_KEY", "OB1_LLM_BASE_URL");
  if (chatIsOwn) {
    // The same base spelled twice shares the embeddings key (embed.ts); only a
    // chat endpoint that stands alone — a different base, or its own userinfo
    // (SMD-2885) — leaves OB1_LLM_API_KEY behind, and only then is it named.
    const unshared = embEndpoint.key && !chatEndpoint.key && chatEndpoint !== embEndpoint
      ? (env.OB1_LLM_API_KEY ? "OB1_LLM_API_KEY" : "OPENROUTER_API_KEY")
      : undefined;
    if (chatEndpoint === embEndpoint) {
      // The same base in both knobs and no credential of its own: the embeddings
      // endpoint, whose row above is its credential — not OB1_CHAT_* knobs that
      // are not set (second review pass).
      add("chat credential", "ok", "the embeddings endpoint's — OB1_CHAT_BASE_URL names the same base, so the provider credential row is this one's too");
    } else {
      credentialRow("chat credential", chatEndpoint, localChat, knobFor("chat"), "OB1_CHAT_API_KEY", "OB1_CHAT_BASE_URL", unshared);
    }
  }
}
