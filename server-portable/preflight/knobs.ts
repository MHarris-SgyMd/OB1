/**
 * preflight/knobs.ts — the knobs (SMD-4720): the stop grace, the vector mender, the provider re-probe and the runs'
 * retention, each said only when set, and the background slots in force, always said.
 */

import { drainBoundFrom } from "../shutdown.ts";
import { resolveJevConfig } from "../jev.ts";
import { slotsSettingFrom } from "../slots.ts";
import type { Context } from "./context.ts";

export function check(ctx: Context): void {
  const { add, env, embEndpoint, chatEndpoint, mend: MEND, reprobe: REPROBE, runRetention: RUN_RETENTION } = ctx;
  // ── Stop grace ───────────────────────────────────────────────────────────────

  // Only when set (SMD-2250, review pass 4). Compose appends `s` to it for the
  // server's stop_grace_period, so a value the server cannot read as whole
  // seconds makes the two disagree — `1m` a 1 ms kill while the server plans
  // 8 s of drain — and a container that refuses to start says so where a log
  // warning would not.
  if (env.OB1_STOP_GRACE) {
    const grace = drainBoundFrom(env.OB1_STOP_GRACE);
    if (grace.problem) {
      add("stop grace", "fail", grace.problem, "Set OB1_STOP_GRACE to the platform's grace period in whole seconds, no unit (30, not 30s), or unset it for Docker's 10.");
    } else {
      add("stop grace", "ok", `${grace.graceS} s (OB1_STOP_GRACE) — a stop drains what is in flight for up to ${grace.drainBoundMs / 1000} s`);
    }
  }

  // ── Vector mender ────────────────────────────────────────────────────────────

  // Only when set, as the stop grace is (SMD-2889): unset is every 60 s. A value
  // the servers cannot read is the default there, with a warning in their log
  // that an operator may never read — said here as well.
  if (env.OB1_VECTOR_MEND_INTERVAL !== undefined && env.OB1_VECTOR_MEND_INTERVAL !== "") {
    if (MEND.problem) add("vector mender", "warn", MEND.problem, "Set OB1_VECTOR_MEND_INTERVAL to whole seconds from 1 to 86400, or off, or unset it for 60.");
    else if (MEND.intervalS === 0) add("vector mender", "ok", "off (OB1_VECTOR_MEND_INTERVAL) — a thought saved without a vector keeps none until a db/reembed.ts pass gives it one");
    else add("vector mender", "ok", `every ${MEND.intervalS} s (OB1_VECTOR_MEND_INTERVAL) — the servers embed the thoughts saved without a vector once the provider answers and the egress gate allows`);
  }
  // The same for the re-probe (SMD-2890): only when set.
  if (env.OB1_PROVIDER_REPROBE_INTERVAL !== undefined && env.OB1_PROVIDER_REPROBE_INTERVAL !== "") {
    if (REPROBE.problem) add("provider re-probe", "warn", REPROBE.problem, "Set OB1_PROVIDER_REPROBE_INTERVAL to whole seconds from 1 to 3600, or off, or unset it for 15.");
    else if (REPROBE.intervalS === 0) add("provider re-probe", "ok", "off (OB1_PROVIDER_REPROBE_INTERVAL) — the servers probe once at start, and a server serving degraded leaves it only when a call is answered (a capture's, an edit's, a search's, the vector mender's)");
    else add("provider re-probe", "ok", `every ${REPROBE.intervalS} s (OB1_PROVIDER_REPROBE_INTERVAL) while a local embedding provider does not answer — the servers leave degraded when it does`);
  }

  // The runs' retention (SMD-5501 PR 2): only when set, as the knobs above; unset is 7 days. A value the REST core
  // cannot read deletes nothing there, with a warning in its log that an operator may never read.
  if (env.OB1_RUN_RETENTION_DAYS !== undefined && env.OB1_RUN_RETENTION_DAYS !== "") {
    if (RUN_RETENTION.problem || RUN_RETENTION.days === null) add("run retention", "warn", RUN_RETENTION.problem ?? "OB1_RUN_RETENTION_DAYS did not read", "Set OB1_RUN_RETENTION_DAYS to whole days from 1 to 3650, or unset it for 7. Until then the REST core closes runs as before and deletes no closed run's row.");
    else add("run retention", "ok", `${RUN_RETENTION.days} day${RUN_RETENTION.days === 1 ? "" : "s"} (OB1_RUN_RETENTION_DAYS) — the REST core's run sweep deletes a run's row that long after the run closed; an open run is closed at its deadline, never deleted`);
  }

  // The background slots in force (SMD-3379 PR 2b-2a), on by default since PR 2b-2b: a local model server's chat and
  // embedding calls held to OB1_MODEL_SLOTS less one, the decide tier's to one, OB1_BACKGROUND_SLOTS' own shares over
  // them, holding every endpoint. A value the servers and the passes cannot read leaves the defaults, with a line in each
  // process's log an operator may never read; the host rule warns where a share leaves a model server no slot for live
  // calls, and where a decide share above one queues background calls at a tier that answers one request at a time.
  {
    const st = slotsSettingFrom(env.OB1_BACKGROUND_SLOTS, env.OB1_MODEL_SLOTS);
    const jevConfigured = resolveJevConfig(env);
    // Whether a share's endpoint is local, by its type (a model's override by its prefix): what the defaults hold.
    const endpointLocal = (k: string) => (k.startsWith("chat") ? chatEndpoint.local : k.startsWith("embed") ? embEndpoint.local : jevConfigured?.endpoint.local === true);
    const listed = (m: ReadonlyMap<string, number>) => [...m].map(([k, v]) => `${k}=${v}`).join(", ");
    const where = "background model calls held to these shares of each model's slots on its server (the decide tier's per server) across the brain's processes, a live call never; the workers' waits are on brain_info's Model calls row, the servers' in their metrics where a collector is named";
    // The local endpoints the defaults hold: chat and embeddings, one endpoint or two, and the decide tier's.
    const locals = [...new Set([embEndpoint.local ? (chatEndpoint === embEndpoint ? "embeddings and chat" : "embeddings") : "", chatEndpoint !== embEndpoint && chatEndpoint.local ? "chat" : "", jevConfigured?.endpoint.local ? "decide" : ""].filter(Boolean))];
    // The host rule: a chat or embedding share as large as the local server's slots leaves live calls none — set, on a
    // local endpoint, for OB1_MODEL_SLOTS speaks of the local server alone; by default, a server of one slot, where
    // some endpoint is local (review pass 1). The decide tier answers one request at a time, so a share of it above one
    // queues background calls ahead of a capture's live genre call.
    const ownShares = [...(st.set ?? new Map<string, number>())];
    const full = st.defaults === null ? [] : ownShares.filter(([k, v]) => !k.startsWith("decide") && endpointLocal(k) && v >= st.modelSlots).map(([k]) => k);
    // OB1_MODEL_SLOTS reaches a held share only through a local chat or embedding endpoint: the decide tier's is one
    // whatever it says (review pass 2).
    const noReserve = st.defaults !== null && st.modelSlots === 1 && (chatEndpoint.local || embEndpoint.local);
    const decideQueue = st.defaults === null || jevConfigured === null ? [] : ownShares.filter(([k, v]) => k === "decide" && v > 1).map(([, v]) => v);
    if (st.defaults === null) add("background slots", "ok", `off (OB1_BACKGROUND_SLOTS) — background model calls are not held`);
    else {
      const own = st.set ? `; ${listed(st.set)} set (OB1_BACKGROUND_SLOTS), every endpoint's` : "";
      // The defaults as they stand: a type the value's own share gives is its, everywhere (review pass 1); a type's
      // default only where its endpoint is local, a remote one's calls not held (review pass 2); none said where no
      // endpoint is local.
      const shown = new Map([...st.defaults].filter(([k]) => !st.set?.has(k) && endpointLocal(k)));
      const byDefault = !locals.length
        ? "none by default: no endpoint is declared local (OB1_LLM_LOCAL, OB1_CHAT_LOCAL, OB1_JEV_LOCAL)"
        : `${shown.size ? listed(shown) : "none"} by default on the local ${locals.join(", ")} endpoint(s)${chatEndpoint.local || embEndpoint.local ? ` (OB1_MODEL_SLOTS ${st.modelSlots}, ${st.modelSlots === 1 ? "none" : "one"} left for live calls)` : ""}`;
      const detail = `${byDefault}${own} — ${where}`;
      const problems = [...st.problems,
        ...(full.length ? [`${full.join(", ")} take${full.length === 1 ? "s" : ""} every one of the local server's OB1_MODEL_SLOTS ${st.modelSlots}, leaving live calls none`] : []),
        // One fault, one warning: a share of its own as large as a server of one slot is that fault already (review pass 3).
        ...(noReserve && !full.length ? ["OB1_MODEL_SLOTS 1 leaves live calls no slot: background calls take the one"] : []),
        ...(decideQueue.length ? [`decide=${decideQueue[0]} queues that many background calls ahead of a capture's live genre call at a tier that answers one request at a time`] : [])];
      if (problems.length) add("background slots", "warn", `${problems.join("; ")} — in force: ${detail}`, "Correct the value as the line says: a chat or embedding share below OB1_MODEL_SLOTS, decide=1, OB1_MODEL_SLOTS the model server's parallel calls per model (its OLLAMA_NUM_PARALLEL) — a server of one slot leaves live calls none, so raise its OLLAMA_NUM_PARALLEL and OB1_MODEL_SLOTS together to 2 or more — or OB1_BACKGROUND_SLOTS=off.");
      else add("background slots", "ok", detail);
    }
  }
}
