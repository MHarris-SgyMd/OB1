/**
 * preflight/tier.ts — the typed-decision tier's rows (SMD-2050, SMD-4720): the shared tier at OB1_JEV_BASE_URL
 * and decide mode's own at OB1_CONSOLIDATE_DECIDER_URL (SMD-3326), each a tier row, an egress row and, under
 * --deep, one decision. tierRows reads local-endpoint.ts's probe helpers and egress.ts's egressRow.
 */

import { shownBase } from "../embed.ts";
import { jevDecide, jevInfo, resolveDecideTier, resolveJevConfig, type JevConfig } from "../jev.ts";
import { hostnameOf, LOCAL_PROBE_SECONDS, LOCAL_PROBE_TIMEOUT_MS, probeFailure, proxyKnobFor, resolveFirst } from "./local-endpoint.ts";
import { egressRow } from "./egress.ts";
import type { Check, Context } from "./context.ts";

/** One typed-decision tier for tierRows: what to dial, and how its rows name it and its remedies. */
type TierProbe = {
  /** The rows' prefix: `<row> tier`, `<row> egress`, `<row> decision`. */
  row: "jev" | "decide";
  cfg: JevConfig;
  baseKnob: string;
  localKnob: string;
  /** The model it is held to, the knob that holds it, and whether another model fails the row (else it warns). */
  want: string | undefined;
  wantKnob: string;
  wantFails: boolean;
  /**
   * A tier whose name does not resolve, that answers nothing, refuses the request, answers not as the tier or with an
   * untrusted certificate, or fails --deep's decision: "fail" for the shared one, which the server itself asks
   * (capture's genre facet), so preflight fails the start; "warn" for decide mode's own, which only the consolidation
   * pass asks — until it answers that pass decides nothing (jev/h2o/README.md, "When the tier is down", says how a
   * follower and a one-shot run each go on; review passes 2 and 3), and a pass's tier must not stop the server starting.
   */
  down: "fail" | "warn";
  /** The compose service's name, so a host of that name gets the service's remedies, and every other the start one. */
  serviceHost: string;
  /** What the tier is, in a remedy: "the jev service", or "decide mode's adapter". */
  names: string;
  start: string;
  notRunning: string;
  notListening: string;
  /** What a refusing egress gate means for this tier's callers. */
  refusedMeans: string;
};

/** One tier's rows. `results` is the report so far, read for this tier's own row before its decision. */
async function tierRows(ctx: Context, results: readonly Check[], t: TierProbe): Promise<void> {
  const { add, deep } = ctx;
  // SMD-1875's rules for a probed endpoint, followed here (the merge review):
  // the base shown masked, since this row runs on every start; the name
  // resolved before it is dialled; the failure in probeFailure's words.
  const TIER = `${t.row} tier`;
  const base = t.cfg.endpoint.base;
  const at = shownBase(t.cfg.endpoint);
  const masked = (message: string) => message.split(base).join(at);
  const host = hostnameOf(base);
  const unresolved = await resolveFirst(host);
  if (unresolved) {
    add(TIER, t.down, `nothing answers at ${at} — ${unresolved.why} (GET /info, ${LOCAL_PROBE_SECONDS} timeout)`, host === t.serviceHost ? t.notRunning : t.start);
  } else try {
    const info = await jevInfo(t.cfg, { timeoutMs: LOCAL_PROBE_TIMEOUT_MS, probe: "preflight" });
    const pins = `${info.model.name} (${info.model.source}@${info.model.revision.slice(0, 8)}, weights ${info.model.weights_sha256.slice(0, 12)}…)`;
    // The model it is held to, and the knob that holds it (the caller's): a tier held by its own model knob
    // fails on another; one held to decide mode's decider warns, as the decide mode row does: only the pass refuses it.
    const want = t.want;
    const knob = t.wantKnob;
    if (want && info.model.name !== want) {
      add(TIER, t.wantFails ? "fail" : "warn", `${at} serves ${pins}, and ${knob} expects ${want}${t.wantFails ? "" : " — the consolidation pass decides nothing (jev/h2o/README.md, \"When the tier is down\"); capture is unaffected"}`,
          `Point ${t.baseKnob} at the tier serving ${want}, or set ${knob}=${info.model.name}${knob === "OB1_CONSOLIDATE_DECIDER" ? " (a new pass key)" : ""}`
          // The shared tier held to the decider: decide mode can have a tier of its own instead (review pass 2).
          + `${t.baseKnob !== "OB1_CONSOLIDATE_DECIDER_URL" && knob === "OB1_CONSOLIDATE_DECIDER" ? `, or give decide mode a tier of its own at OB1_CONSOLIDATE_DECIDER_URL` : ""}.`);
    } else {
      add(TIER, "ok", `${at} serves ${pins} — ${info.contract}, ${info.kinds.join(" and ")} decisions, up to ${info.max_options} options, ${info.max_tokens} tokens${want ? ` (${knob})` : ""}`);
    }
  } catch (e) {
    // Four answers, worded as the provider rows word them (fifth review pass):
    // something answered but not as the tier (a status, a redirect, a body
    // outside the contract — often a base with Ollama's /v1 on it); it
    // answered with a certificate this runtime does not trust (the tier
    // serves plain http); nothing answered; and in each, a proxy variable
    // that routes the call is named, since podman forwards the host's.
    const err = e as Error & { kind?: string };
    const failure = err.kind ? null : probeFailure(e); // the connection's own failure, when the client did not name one
    // An exempt host is dialled direct: the proxy is then not the route, and
    // not the fix (proxyKnobFor, by Bun's NO_PROXY rule).
    const proxy = proxyKnobFor(base);
    const route = proxy ? `; ${proxy} is set, so this call goes through that proxy unless NO_PROXY names ${host}` : "";
    const viaProxy = proxy ? `Add ${host} to NO_PROXY (and no_proxy) for the server, or unset ${proxy} for it. Otherwise: ` : "";
    if (err.kind === "http" && (err as { status?: number }).status === 401) {
      // A 401 is about the credential, not the path: the base's user and
      // password are the tier's only one (SMD-2885, fourth review pass).
      add(TIER, t.down, `${at} answers, but refuses the request: ${masked(err.message)}${route}`,
          `${viaProxy}${t.cfg.endpoint.userinfo ? `The user and password in ${t.baseKnob} are rejected. Check them.` : `It wants a credential and none was sent: put a user and password in ${t.baseKnob}.`}`);
    } else if (err.kind === "http" || err.kind === "body") {
      add(TIER, t.down, `${at} answers, but not as the tier: ${masked(err.message)}${route}`,
          `${viaProxy}Check ${t.baseKnob} is the tier's base with no path — its routes are /health, /info and /decide (not Ollama's /v1) — and that it names ${t.names}, not another.`);
    } else if (failure?.kind === "tls") {
      add(TIER, t.down, `${at} answers, but ${failure.why}${route}`,
          `${viaProxy}The tier serves plain http: use http:// in ${t.baseKnob}, or trust the issuer of whatever terminates TLS in front of it for the server (NODE_EXTRA_CA_CERTS=<ca.pem>).`);
    } else {
      const why = failure ? failure.why : `no HTTP answer in ${LOCAL_PROBE_SECONDS}`;
      add(TIER, t.down, `nothing answers at ${at} — ${why} (GET /info, ${LOCAL_PROBE_SECONDS} timeout)${route}`, viaProxy + (host === t.serviceHost ? t.notListening : t.start));
    }
  }
  egressRow(ctx, `${t.row} egress`, t.cfg.endpoint, t.localKnob, "decision", t.refusedMeans, false);
  if (!deep) {
    add(`${t.row} decision`, "skip", "not checked — pass --deep to make one decision");
  } else if (!results.some((r) => r.name === TIER && r.status === "ok")) {
    // Named as the row ended, not as a down tier would end it: the shared tier's held to the decider warns (review pass 2).
    add(`${t.row} decision`, "skip", `not checked — the ${TIER} row ${results.some((r) => r.name === TIER && r.status === "fail") ? "failed" : "warned"}`);
  } else {
    try {
      const t0 = performance.now();
      const probe = await jevDecide(t.cfg, { proposition: "the note is about a preflight check", context: "preflight: checking that the decision tier answers" }, { kind: "decision", actor: "preflight" }, { probe: "preflight" });
      add(`${t.row} decision`, "ok", `one binary decision in ${(performance.now() - t0).toFixed(0)} ms: p ${probe.p === null ? "null" : probe.p.toFixed(3)}, insufficient ${probe.pInsufficient.toFixed(3)}, temperature ${probe.result.temperature} — the answer is a distribution over the decision's options`);
    } catch (e) {
      const err = e as Error & { kind?: string };
      add(`${t.row} decision`, err.kind === "egress" ? "warn" : t.down, masked(err.message),
          err.kind === "egress" ? `See the ${t.row} egress row.` : "The tier answered /info but not /decide in the contract's shape — check its log.");
    }
  }
}

/** The shared tier's rows, decide mode's own tier's, and a warning when decide mode's URL is set with no decider. */
export async function check(ctx: Context, results: readonly Check[]): Promise<void> {
  const { add, env, resolvedEmbed } = ctx;
  const jevCfg = resolveJevConfig(env);
  // Decide mode's own tier (a tier per caller, SMD-3326): when OB1_CONSOLIDATE_DECIDER_URL names one, the shared tier is
  // no longer the decider's, and decide mode's gets rows of its own.
  const decideTier = resolvedEmbed.decider ? resolveDecideTier(env) : null;
  // Its URL with no decider is read by nothing: say so, rather than run judge mode without a word (review pass 2).
  if (!resolvedEmbed.decider && (env.OB1_CONSOLIDATE_DECIDER_URL ?? "").trim()) {
    add("decide tier", "warn", "OB1_CONSOLIDATE_DECIDER_URL is set, but OB1_CONSOLIDATE_DECIDER is not — decide mode is off, so nothing asks that tier and the consolidation pass judges with OB1_JUDGE_MODEL",
        "Set OB1_CONSOLIDATE_DECIDER to the model that tier serves to turn decide mode on, or unset OB1_CONSOLIDATE_DECIDER_URL.");
  }
  // Off unless OB1_JEV_BASE_URL is set. Set, the tier is dialled on every
  // run, not only under --deep: GET /info sends no text and costs no model
  // call, and a wrong or unreachable URL then fails here rather than at the
  // first spike's first decision. --deep also makes one decision, through the
  // client and its egress gate, and checks the answer's shape.
  if (!jevCfg) {
    add("jev tier", "skip", "OB1_JEV_BASE_URL is unset — the typed-decision tier is off (capture's genre facet and the spikes ask it; decide mode can have its own at OB1_CONSOLIDATE_DECIDER_URL)");
  } else {
    // Held to OB1_JEV_MODEL, else to decide mode's decider while decide mode asks this tier (SMD-3115).
    const heldToDecider = !jevCfg.model && !!resolvedEmbed.decider && decideTier?.own !== true;
    await tierRows(ctx, results, {
      row: "jev", cfg: jevCfg, baseKnob: "OB1_JEV_BASE_URL", localKnob: "OB1_JEV_LOCAL",
      want: jevCfg.model ?? (heldToDecider ? resolvedEmbed.decider : undefined),
      wantKnob: jevCfg.model ? "OB1_JEV_MODEL" : "OB1_CONSOLIDATE_DECIDER", wantFails: !!jevCfg.model, down: "fail",
      serviceHost: "jev", names: "the jev service",
      start: "Start it — compose --profile jev, reached as http://jev:8020, or bun jev/serve.ts on the host, reached as http://127.0.0.1:8020 from a checkout and from a container as http://host.containers.internal:8020 under podman machine or http://host.docker.internal:8020 under Docker Desktop (serve.ts binds loopback, which rootless podman and Docker on Linux do not reach: the profile is the route there) — fix OB1_JEV_BASE_URL, or unset it to turn the tier off.",
      // The stack's own service name resolves only while the service runs: the
      // profile is down, or `compose restart api` ran — which does not start
      // what the server depends on (fifth review pass: ~5 restarts a second).
      notRunning: "The jev service is not running: bring the profile up — compose --profile jev up -d (compose restart api does not start it) — or unset OB1_JEV_BASE_URL to turn the tier off.",
      // It resolves and answers nothing: it runs but does not listen yet — it
      // listens only after the fetch and the load, ~20 s on a first start — or is
      // restarting, or the port is not its 8020 (sixth review pass: the
      // not-running remedy was given here too, and dropped "fix the URL").
      notListening: "The jev service is up but not listening: on a first start it fetches the weights (~20 s) before it listens — compose ps shows its health — or it is restarting (compose logs jev), or OB1_JEV_BASE_URL's port is not the service's 8020.",
      refusedMeans: "every decision a caller asks for is refused before it is sent (a ProviderError of kind egress)",
    });
  }
  if (decideTier?.own) {
    // Always its own rows, even at the shared tier's URL: decide mode holds the tier to the decider and reads its own
    // local declaration (OB1_CONSOLIDATE_DECIDER_LOCAL), neither of which the jev rows check (review pass 1: a same-URL
    // shortcut said ok while the pass would refuse a model other than the decider, or an undeclared endpoint).
    // A host process, not a compose service (decided 2026-10-25): H2O-Lightning-4B runs on PyTorch MPS, which only the
    // host has, so its adapter runs beside the stack, kept running by a LaunchAgent (jev/h2o/README.md).
    const START = "Start it on the host — on a Mac, jev/h2o/install.sh makes it and keeps it running as a LaunchAgent, and its --check says what is wrong (jev/h2o/README.md, \"Keep it running\") — reached from a container as http://host.containers.internal:8022 under podman machine or http://host.docker.internal:8022 under Docker Desktop; fix OB1_CONSOLIDATE_DECIDER_URL, or unset it to ask the shared tier at OB1_JEV_BASE_URL. Capture and search are unaffected; the consolidation pass decides nothing until it answers (jev/h2o/README.md, \"When the tier is down\").";
    await tierRows(ctx, results, {
      row: "decide", cfg: decideTier.cfg, baseKnob: "OB1_CONSOLIDATE_DECIDER_URL", localKnob: "OB1_CONSOLIDATE_DECIDER_LOCAL",
      want: resolvedEmbed.decider, wantKnob: "OB1_CONSOLIDATE_DECIDER", wantFails: false, down: "warn",
      serviceHost: "", names: "decide mode's adapter", start: START, notRunning: START, notListening: START,
      refusedMeans: "the verdict is never sent (a ProviderError of kind egress), that pair recorded on its claim and the next judged; db/consolidate.ts refuses to start only when the policy refuses every call",
    });
  }
}
