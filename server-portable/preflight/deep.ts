/**
 * preflight/deep.ts — the model provider's rows under --deep (SMD-4720): the embedding endpoint's probe and one
 * chat probe per model (metadata, judge, escalation), each as the server calls it, and the telemetry row that says
 * whether those probes' spans and points were sent (SMD-1849 PR 2d).
 * Without --deep the embedding provider's row says it was not checked, and nothing else is added.
 */

import { isRedirect, shownBase, shownLocation, type ProviderEndpoint } from "../embed.ts";
import { hostOf } from "../egress.ts";
import { statusType, withProviderSpan } from "../spans.ts";
import { modelCall } from "../model-call.ts";
import type { Context } from "./context.ts";

/** The service --deep's spans and points are sent as (OTEL_SERVICE_NAME, set, names it instead), and how long their send is waited for. */
const PREFLIGHT_SERVICE = "open-brain-preflight";
const PREFLIGHT_FLUSH_MS = 5_000;

/**
 * What a 401 to a --deep probe asks the operator to check: the credential that
 * was sent, by the knob that holds it — the key, the base's user and password
 * (SMD-2885), or nothing at all (fourth review pass).
 */
function rejectedRemedy(at: ProviderEndpoint, keyKnob: string, baseKnob: string): string {
  if (at.key) return `The key is rejected. Check ${keyKnob}.`;
  if (at.userinfo) return `The user and password in ${baseKnob} are rejected. Check them.`;
  return `It wants a credential and none was sent: set ${keyKnob}, or a user and password in ${baseKnob}.`;
}

/**
 * A --deep probe's redirect (SMD-2908), or null: the row's words and its fix. The probes follow none, as the
 * server's calls follow none — following one would dial, under a row naming the base, wherever it points.
 */
function redirectRow(r: Response, at: ProviderEndpoint, knob: string): { detail: string; fix: string } | null {
  if (!isRedirect(r.status)) return null;
  const to = r.headers.get("location");
  void r.body?.cancel().catch(() => {});
  return {
    detail: `${shownBase(at)} answered ${r.status}${to ? `, redirecting to ${shownLocation(to, r.url || at.base)}` : ""} — the brain's calls follow no redirect, which would carry the text past the egress gate (SMD-2908)`,
    fix: `Set ${knob} to where it points; the egress gate then judges that base.`,
  };
}

/** The embedding provider's row (a skip without --deep), and under --deep each chat model's and the telemetry row. */
export async function check(ctx: Context): Promise<void> {
  const { add, env, deep, embModel, embDim, resolvedEmbed, metaModel, judgeModel, embEndpoint, chatEndpoint, localEmbeddings, localChat } = ctx;
  // --deep's probes as the server's calls are measured (SMD-1849 PR 2d): each a
  // span and a point on gen_ai.client.operation.duration, sent where a collector
  // is named, so a stack no one has used yet already has a first point. Loaded
  // under --deep alone: a plain preflight, the one every container start runs,
  // starts no SDK. What the start says, and how the send went, is the telemetry
  // row's.
  const telemetry = deep ? await import("../telemetry.ts") : undefined;
  const telemetrySaid: import("../telemetry.ts").Said[] = [];
  /** The provider probes made, for the telemetry row: a flush that found nothing left is no proof none ran (the span batch may have sent them). */
  let probes = 0;
  // One export and exit: no uptime gauge, which the observability profile's silent-server rule would read as a server gone (SMD-3050).
  const telemetryStarted = telemetry ? await telemetry.startTelemetry(PREFLIGHT_SERVICE, (line, kind) => telemetrySaid.push({ line, kind }), undefined, { oneShot: true }) : false;

  /**
   * A probe as a provider call's span and point, marked `ob1.probe` so a backend
   * tells it from the server's calls when both carry one service's name: its
   * time to the answer's headers, its error the status a provider refused with
   * (statusType's, as providerCall's) or the runtime's code where no answer came (providerCall's also reads the
   * body, and names a timeout and a body that is no JSON), and no token counts.
   */
  async function probed(operation: "embeddings" | "chat", model: string, base: string, call: () => Promise<Response>): Promise<Response> {
    probes += 1;
    // Through the model-call seam (SMD-3379 PR 2a), to the answer's headers: the caller reads its small body at once.
    return modelCall({ type: operation === "embeddings" ? "embed" : "chat", model, base, purpose: "probe" }, () => withProviderSpan(operation, model, base, async (span) => {
      const r = await call();
      if (!r.ok) span.end("error", statusType(r.status));
      return r;
    }, undefined, { "ob1.probe": "preflight", "ob1.call.class": "background" }));
  }

  // Two probes, one per endpoint, each in its own try: a chat base that is
  // down fails the metadata row by its own name and leaves the embeddings row
  // to say what it found, where one try around both reported every chat
  // failure as the embedding provider's (SMD-1902). Each sends exactly what
  // the server sends — the endpoint's own headers, and for embeddings the
  // `dimensions` parameter when the server would — so a pass here is a pass
  // for the first capture.
  if (!deep) {
    add("embedding provider", "skip", "not checked — pass --deep to call the provider");
  } else if (!embEndpoint.key && !embEndpoint.userinfo && !localEmbeddings) {
    add("embedding provider", "skip", "no credential to test with");
  } else {
    try {
      const { resolveEmbeddingDimensions: resolveDims } = await import("../../db/config.mjs");
      const wantsTruncation = resolveDims(env.OB1_EMBEDDING_DIMENSIONS, embDim, embModel);
      const r = await probed("embeddings", embModel, embEndpoint.base, () => fetch(`${embEndpoint.base}/embeddings`, {
        method: "POST",
        headers: embEndpoint.headers,
        // Send exactly what the server will send. Omitting `dimensions` here would
        // let preflight pass against a provider that ignores or rejects it, and the
        // failure would surface on the first real capture instead.
        body: JSON.stringify({
          model: embModel,
          input: "preflight",
          ...(wantsTruncation ? { dimensions: embDim } : {}),
        }),
        redirect: "manual",
      }));
      const redirected = redirectRow(r, embEndpoint, "OB1_LLM_BASE_URL");
      if (redirected) {
        add("embedding provider", "fail", redirected.detail, redirected.fix);
      } else if (!r.ok) {
        add("embedding provider", "fail", `${shownBase(embEndpoint)} returned ${r.status}`,
            r.status === 401 ? rejectedRemedy(embEndpoint, "OB1_LLM_API_KEY (or OPENROUTER_API_KEY)", "OB1_LLM_BASE_URL") : "Check the provider's status and credit balance.");
      } else {
        const d = (await r.json()) as { data?: [{ embedding?: number[] }] };
        const dim = d.data?.[0]?.embedding?.length;
        if (dim === embDim) add("embedding provider", "ok", `${embModel} returns ${dim} dimensions, matching the schema`);
        else if (wantsTruncation)
          add("embedding provider", "fail",
              `${embModel} returned ${dim} dimensions despite being asked for ${embDim}`,
              "The provider ignored the `dimensions` parameter. Unset OB1_EMBEDDING_DIMENSIONS and " +
              `set OB1_EMBEDDING_DIM=${dim}, or choose a provider that honours it.`);
        else add("embedding provider", "fail", `${embModel} returned ${dim} dimensions, but the schema is vector(${embDim})`,
                 `Set OB1_EMBEDDING_DIM=${dim} before any data exists, choose a model that returns ${embDim}, ` +
                 (dim && dim > embDim ? "or set OB1_EMBEDDING_DIMENSIONS=on if the model supports truncation." : "."));
      }
    } catch (e) {
      add("embedding provider", "fail", (e as Error).message, `Network reachability to ${hostOf(embEndpoint.base)}.`);
    }
  }

  if (deep) {
    // Both chat models need JSON mode — extraction and the judge each parse the
    // reply as an object — so each is probed under its own row when they differ,
    // and a judge model the endpoint does not serve fails the `judge model` row
    // rather than the first pass of db/consolidate.ts (SMD-1901). One model,
    // one probe: the two rows would otherwise report one call twice.
    // The escalation target the worker would ACTUALLY dial (SMD-2000): windowingFor
    // applies the rule — active only with reasoning off (a runaway exists only
    // under a budget) and when it is not the metadata model — so the probe never
    // fires for a model the worker would never reach.
    const { windowingFor } = await import("../entities.ts");
    const escalateModel = windowingFor(resolvedEmbed).escalateModel ?? "";
    const probes: [row: string, model: string, consequence: string][] = [
      ["metadata model", metaModel, "Capture would still succeed, but every thought would be tagged uncategorized."],
      ...(judgeModel !== metaModel
        ? [["judge model", judgeModel, "Capture is unaffected; db/consolidate.ts would fail every pair it judges."] as [string, string, string]]
        : []),
      // The escalation target (SMD-2000), when it is a third distinct model: a
      // runaway is remade on it, so it must honour JSON mode too, or the answer
      // it was meant to rescue is malformed and the thought fails.
      ...(escalateModel && escalateModel !== judgeModel
        ? [["extraction escalation model", escalateModel, "Capture and the judge are unaffected; a runaway extraction escalated to it would fail rather than be rescued."] as [string, string, string]]
        : []),
    ];
    for (const [row, model, consequence] of probes) {
      if (!chatEndpoint.key && !chatEndpoint.userinfo && !localChat) {
        add(row, "skip", `no credential to test ${shownBase(chatEndpoint)} with`);
        continue;
      }
      try {
        // Both callers parse the reply as JSON. Providers differ here — Ollama's
        // OpenAI layer has been inconsistent about response_format — and one that
        // ignores it degrades every capture to "uncategorized", or fails every
        // pair the judge is shown, without ever failing a request.
        const m = await probed("chat", model, chatEndpoint.base, () => fetch(`${chatEndpoint.base}/chat/completions`, {
          method: "POST",
          headers: chatEndpoint.headers,
          body: JSON.stringify({
            model,
            response_format: { type: "json_object" },
            messages: [{ role: "user", content: 'Reply with only this JSON: {"ok":true}' }],
          }),
          redirect: "manual",
        }));
        const redirected = redirectRow(m, chatEndpoint, chatEndpoint === embEndpoint ? "OB1_LLM_BASE_URL" : "OB1_CHAT_BASE_URL");
        if (redirected) {
          add(row, "fail", `${model}: ${redirected.detail}`, `${redirected.fix} ${consequence}`);
        } else if (!m.ok) {
          add(row, "fail", `${model} returned ${m.status} from ${shownBase(chatEndpoint)}`,
              (m.status === 401
                ? `${chatEndpoint === embEndpoint
                  ? rejectedRemedy(chatEndpoint, "OB1_LLM_API_KEY (or OPENROUTER_API_KEY)", "OB1_LLM_BASE_URL")
                  : rejectedRemedy(chatEndpoint, "OB1_CHAT_API_KEY", "OB1_CHAT_BASE_URL")} `
                : "") + consequence);
        } else {
          const md = (await m.json()) as { choices?: [{ message?: { content?: string } }] };
          const content = md.choices?.[0]?.message?.content ?? "";
          try {
            const parsed = JSON.parse(content);
            add(row, typeof parsed === "object" && parsed !== null ? "ok" : "warn",
                typeof parsed === "object" && parsed !== null
                  ? `${model} honours JSON mode at ${shownBase(chatEndpoint)}`
                  : `${model} returned JSON that is not an object`);
          } catch {
            add(row, "warn", `${model} did not return parseable JSON in JSON mode`, consequence);
          }
        }
      } catch (e) {
        add(row, "fail", `${model} at ${shownBase(chatEndpoint)}: ${(e as Error).message}`,
            `Network reachability to ${hostOf(chatEndpoint.base)}. ${consequence}`);
      }
    }
  }

  // Telemetry: --deep's probes sent (SMD-1849 PR 2d).
  if (telemetry) {
    let sent: Awaited<ReturnType<typeof telemetry.flushTelemetry>>;
    if (telemetryStarted) {
      // The send and the SDK's shutdown under one bound, as a server's stop gives its flush one: a collector that never
      // answers, or one the exporter retries, costs this run 5 s, not the exporter's retries.
      const deadline = Bun.sleep(PREFLIGHT_FLUSH_MS).then(() => "timeout" as const);
      sent = await Promise.race([telemetry.flushTelemetry(), deadline]);
      await Promise.race([telemetry.stopTelemetry(), deadline]);
    }
    // What was said read once the send and the shutdown are done, so the send's own losses are among it (review pass 1).
    const row = telemetry.telemetryRow({ started: telemetryStarted, said: telemetrySaid, urls: telemetry.planTelemetry().urls, probes, sent, boundMs: PREFLIGHT_FLUSH_MS });
    add("telemetry", row.status, row.detail, row.fix);
  }
}
