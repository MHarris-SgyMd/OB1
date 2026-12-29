/**
 * preflight/egress.ts — what may leave the box (SMD-1903, SMD-4720): the egress policy's rows, then one row
 * per endpoint; egressRow is the typed-decision tier's row too.
 */

import { shownBase, type ProviderEndpoint } from "../embed.ts";
import { EGRESS_UNITS, KEYED_UNITS, hostOf, localKnob, type EgressTerm, type EgressUnit } from "../egress.ts";
import { pluginNames } from "../core/plugins.ts";
import { isLocalEndpoint, type Context } from "./context.ts";

// ── Egress: what may leave the box (SMD-1903) ───────────────────────────────

const showTerms = (ts: EgressTerm[]) => (ts.length ? `${ts.length} term(s): ${ts.map((t) => `${t.unit}:${t.value}`).join(", ")}` : "no terms");
/**
 * The gate's mode and terms, then per endpoint what a capture's text will do
 * — in words, before the first capture. A policy that did not parse FAILS:
 * the gate then refuses everything, and only this row says which line is
 * wrong. `off` is a warning, not a failure: the operator may choose it, and
 * this is where the choice is read back.
 */
export function check(ctx: Context): void {
  const { add, env, egress, embEndpoint, chatEndpoint, mend: MEND } = ctx;
  for (const problem of egress.problems) {
    add("egress policy", "fail", `${problem} — the gate fails closed (deny) until this is fixed`,
        `OB1_EGRESS_POLICY is deny, allow or off; OB1_EGRESS_ALLOW and OB1_EGRESS_DENY are comma-separated unit:value terms (units: ${EGRESS_UNITS.join(", ")}).`);
  }
  if (!egress.problems.length) {
    if (egress.mode === "off") {
      add("egress policy", "warn", "off — nothing decides what leaves the box; every model call carries the thought's full text to its endpoint",
          "Set OB1_EGRESS_POLICY=deny and declare the endpoints on this box (OB1_LLM_LOCAL=1, OB1_CHAT_LOCAL=1), or allow with OB1_EGRESS_DENY terms for what must stay.");
    } else if (egress.mode === "deny") {
      add("egress policy", "ok", `deny${egress.configured === undefined ? " (the default)" : ""} — a thought's text reaches an endpoint not declared local only under an OB1_EGRESS_ALLOW term; ${showTerms(egress.allow)}`);
    } else {
      add("egress policy", "ok", `allow — a thought's text reaches an endpoint not declared local unless an OB1_EGRESS_DENY term matches; ${showTerms(egress.deny)}`);
    }
    // A `source:` term does NOT gate a capture_thought capture: its `source` is
    // the caller's claim (SMD-1298), dodged by naming another label or none, so
    // the handler keeps it off the subject and no term can match it (SMD-1941).
    // It gates the row's OWN label — the value the server wrote — at an edit and
    // at the re-embed and consolidation passes that read the row back (and at
    // db/sync-linear.ts's captures, whose `source` is the server's). Who may
    // capture is `actor:`, which the key proves. Said here, where a policy is
    // read back (ninth review pass; SMD-1941).
    const sourceTerms = [...egress.allow, ...egress.deny].filter((t) => t.unit === "source");
    if (sourceTerms.length && egress.mode !== "off") {
      add("egress policy", "warn", `${sourceTerms.length} source: term(s) (${sourceTerms.map((t) => `source:${t.value}`).join(", ")}) do NOT gate a capture_thought capture — its \`source\` is the caller's claim, kept off the gate (SMD-1941); they gate a row's stored label at an edit and the re-embed/consolidation passes, and db/sync-linear.ts's captures`,
          "Gate who may capture with actor:<key name>; keep source: terms for what a row's label says, not for who may send.");
    }
    // A plugin: term names the plugin whose model call it gates. One naming no
    // plugin OB1_PLUGINS enables matches nothing — a typo that lets out, or
    // holds back, nothing it was written for (PR 3a's second review pass).
    const enabled = new Set(pluginNames(env.OB1_PLUGINS).map((n) => n.toLowerCase()));
    const strayPlugins = [...egress.allow, ...egress.deny].filter((t) => t.unit === "plugin" && !enabled.has(t.value.toLowerCase()));
    if (strayPlugins.length && egress.mode !== "off") {
      add("egress policy", "warn", `${strayPlugins.map((t) => `plugin:${t.value}`).join(", ")} name(s) no plugin OB1_PLUGINS enables (${[...enabled].join(", ") || "none"}) — such a term matches no call`,
          "Name an enabled plugin, as plugins/registry.ts spells it, or drop the term.");
    }
    // Under allow, a plugin's model call is one subject — its key, its plugin, its
    // text — though its text may hold rows other keys wrote: a row's deny term,
    // or one naming another key, never holds it (PR 3a's fourth review pass; the
    // gate judging each row it carries is SMD-4195). A chat endpoint declared
    // local is never judged, so nothing is said of it (PR 3a's fifth pass).
    const rowDeny = egress.deny.filter((t) => ["actor", "source", "type", "topic"].includes(t.unit));
    if (egress.mode === "allow" && rowDeny.length && enabled.size && !chatEndpoint.local) {
      add("egress policy", "warn", `${rowDeny.map((t) => `${t.unit}:${t.value}`).join(", ")} hold(s) no plugin's model call (ctx.model) whose text carries such a row — the gate sees the call's key, plugin and text, not whose rows the plugin read (SMD-4195); an actor: term holds that key's own calls alone`,
          "Hold a plugin's calls with OB1_EGRESS_DENY=plugin:<name>, or a marker its text carries; or run under deny, where only an OB1_EGRESS_ALLOW plugin: term lets one out.");
    }
    // Terms in the knob the mode does not read decide nothing — a natural
    // misreading (deny + OB1_EGRESS_DENY) that fails closed and silently
    // (first review pass). Said, with the knob the mode reads.
    const unread: [string, EgressTerm[]][] = egress.mode === "deny" ? [["OB1_EGRESS_DENY", egress.deny]] : egress.mode === "allow" ? [["OB1_EGRESS_ALLOW", egress.allow]] : [["OB1_EGRESS_ALLOW", egress.allow], ["OB1_EGRESS_DENY", egress.deny]];
    for (const [knob, terms] of unread) {
      if (!terms.length) continue;
      add("egress policy", "warn", `${knob} has ${terms.length} term(s) but the mode is ${egress.mode}, which reads ${egress.mode === "deny" ? "OB1_EGRESS_ALLOW" : egress.mode === "allow" ? "OB1_EGRESS_DENY" : "neither knob"} — they decide nothing`,
          egress.mode === "off" ? "Set OB1_EGRESS_POLICY to deny or allow for the terms to be read, or drop them." : `Move them to ${egress.mode === "deny" ? "OB1_EGRESS_ALLOW" : "OB1_EGRESS_DENY"}, or change OB1_EGRESS_POLICY.`);
    }
  }
  /** What a refused call costs, per endpoint, for the rows below. */
  const EMB_REFUSED = MEND.intervalS > 0
    ? "captures land without a vector, findable by exact text only, until the gate allows the call (a changed policy takes a restart) — the servers' vector mender then embeds them (SMD-2889)"
    : "captures land without a vector, findable by exact text only — OB1_VECTOR_MEND_INTERVAL is off, so only a db/reembed.ts pass against an endpoint the gate allows embeds them";
  // A plugin: term releases a plugin's call only while the policy parses: until then the gate reads no term (SMD-4190).
  const PLUGIN_REFUSED = egress.problems.length
    ? "an enabled plugin's model call (ctx.model) is refused, whatever OB1_EGRESS_ALLOW plugin: term is set, until the policy parses"
    : "an enabled plugin's model call (ctx.model) is refused unless an OB1_EGRESS_ALLOW plugin: term names it";
  const CHAT_REFUSED = `captures land untagged (no topics, no type), the entity and consolidation passes fail every row they claim, and ${PLUGIN_REFUSED}`;
  if (chatEndpoint === embEndpoint) {
    // One endpoint, either knob declares it; the row names the one that did
    // (the endpoint carries it), or OB1_LLM_LOCAL as the one to set.
    egressRow(ctx, "embeddings egress", embEndpoint, localKnob({ embeddings: embEndpoint, chat: chatEndpoint }, "embeddings"), "embeddings and chat", `${EMB_REFUSED}; ${CHAT_REFUSED}`, true);
  } else {
    egressRow(ctx, "embeddings egress", embEndpoint, "OB1_LLM_LOCAL", "embeddings", EMB_REFUSED, false);
    egressRow(ctx, "chat egress", chatEndpoint, localKnob({ embeddings: embEndpoint, chat: chatEndpoint }, "chat"), "chat", CHAT_REFUSED, true);
  }
}

/**
 * One row per endpoint: declared local (the gate does not apply), or what
 * leaves and under what rule. An endpoint whose NAME is local (isLocalEndpoint)
 * but nothing declared so is the upgrade case — every stack from
 * before the gate — said with its one-line fix: the gate treats it as remote,
 * declared and not guessed, and under the default that refuses every call.
 * `chat`: the endpoint takes the chat calls, a plugin's model call among them.
 */
export function egressRow(ctx: Pick<Context, "add" | "egress">, row: string, at: ProviderEndpoint, knob: string, calls: string, refusedMeans: string, chat: boolean): void {
  const { add, egress } = ctx;
  const host = hostOf(at.base);
  // An allow term over a unit no capture or pass carries lets none of their
  // calls out: a plugin: term reaches a plugin's model call alone, and that
  // goes to the chat endpoint (PR 3a's second review pass — such a term read
  // as "some capture might pass").
  const keyed = egress.allow.filter((t) => (KEYED_UNITS as readonly EgressUnit[]).includes(t.unit));
  const pluginOnly = egress.allow.filter((t) => t.unit === "plugin").map((t) => `plugin:${t.value}`).join(", ");
  const pluginNote = pluginOnly && !keyed.length
    ? chat
      ? `; its only OB1_EGRESS_ALLOW terms (${pluginOnly}) let out those plugins' model calls (ctx.model) and nothing else`
      : `; its only OB1_EGRESS_ALLOW terms (${pluginOnly}) reach a plugin's model call on the chat endpoint, never this one`
    : "";
  if (at.local) {
    add(row, "ok", `${shownBase(at)} is declared local (${knob}) — the ${calls} text stays on the box; the gate does not apply`);
    return;
  }
  if (isLocalEndpoint(at.base)) {
    // The consequence follows the mode (first review pass): under deny with
    // terms every call a term does not match is refused; under allow, any a
    // deny term matches; under off nothing is, today.
    const consequence = egress.problems.length
      ? `, and while the policy does not parse every ${calls} call is refused: ${refusedMeans}`
      : egress.mode === "deny"
        ? keyed.length
          ? `, and under deny every ${calls} call no OB1_EGRESS_ALLOW term matches is refused: ${refusedMeans}`
          : pluginNote
            ? `, and under deny with no allow term a capture or pass can match, every ${calls} call they make is refused${pluginNote}: ${refusedMeans}`
            : `, and under deny with no allow term every ${calls} call is refused: ${refusedMeans}`
        : egress.mode === "allow"
          ? `, and under allow any ${calls} call an OB1_EGRESS_DENY term matches is refused`
          : "; the gate is off, so nothing is refused today — a later deny would refuse every call";
    add(row, "warn", `${shownBase(at)} looks local but is not declared so — the gate treats it as remote${consequence}`,
        `Set ${knob}=1 if this endpoint is on this machine or its private network (declared, not guessed — SMD-1903).`);
    return;
  }
  if (egress.problems.length) {
    add(row, "warn", `every ${calls} call to ${host} is refused while the policy does not parse — ${refusedMeans}`);
    return;
  }
  switch (egress.mode) {
    case "off":
      add(row, "ok", `the full text of every ${calls} call leaves to ${host} — the gate is off`);
      return;
    case "allow":
      add(row, "ok", `the full text of every ${calls} call leaves to ${host}${egress.deny.length ? " unless an OB1_EGRESS_DENY term matches" : " — no OB1_EGRESS_DENY term holds any back"}`);
      return;
    case "deny":
      if (keyed.length) add(row, "ok", `the ${calls} text leaves to ${host} only under an OB1_EGRESS_ALLOW term; otherwise ${refusedMeans}`);
      else add(row, "warn", pluginNote
                 ? `every ${calls} call a capture or pass makes to ${host} is refused — deny with no OB1_EGRESS_ALLOW term over ${KEYED_UNITS.join(", ")}${pluginNote} — so ${refusedMeans}`
                 : `every ${calls} call to ${host} is refused — deny with no OB1_EGRESS_ALLOW term — so ${refusedMeans}`,
               `Declare the endpoint local (${knob}=1) if it is, name what may leave in OB1_EGRESS_ALLOW (actor:<key name>, marker:<tag>, …), or set OB1_EGRESS_POLICY=allow or off — in words, in deploy/.env.`);
  }
}
