/**
 * preflight/local-endpoint.ts — whether a local model endpoint answers at all (SMD-1875, SMD-4720): one probe
 * per local endpoint, and the probe's helpers, which the typed-decision tier's row reads too.
 */

import { isRedirect, shownBase, shownLocation, type ProviderEndpoint } from "../embed.ts";
import { inContainer, isLoopback, PROVIDER_PROBE_TIMEOUT_MS, startsDegraded, type ProbeKind } from "../provider-health.ts";
import { LOCAL_PROVIDER_SERVICES } from "../../db/config.mjs";
import type { Context } from "./context.ts";

// ── Is the local endpoint there at all? (SMD-1875) ──────────────────────────

/**
 * A local endpoint is dialled once, by default: one GET of `/models` with no
 * body and no credential, under a short timeout, and only the connection is
 * judged — any HTTP status is an endpoint that answers, a 5xx, 408 or 429 one
 * not ready yet (a warning, since SMD-2890's review pass 2); what it serves is
 * --deep's question. Until this row preflight's credential rule
 * (isLocalEndpoint, now in context.ts) called an endpoint local by its hostname and
 * connected to nothing without --deep, so an address that reached nothing
 * — the container's own loopback (the code's default, inside a container), the
 * `ollama` service name with no profile, `host.docker.internal` where the
 * runtime does not provide it, a typo in the port — was `preflight OK`, and the
 * first capture failed in 7 ms with the server log ending at `Started server`
 * (measured 2026-09-21 on SMD-1843's baseline). Those still fail — the
 * name that does not resolve, in a container the loopback, a reset, an
 * untrusted certificate, anything unclassified, a failure through a proxy — but since
 * SMD-2890 a resolved name with nothing answering yet only warns, and the
 * server starts degraded (startsDegraded, provider-health.ts): a port typo
 * outside a container is now that warning. Local is the credential rule's
 * union since SMD-2893: a name local, or the endpoint declared local under any
 * name. A hosted endpoint is not dialled here: it costs a credential to prove
 * anything about, which is --deep.
 */
export const LOCAL_PROBE_TIMEOUT_MS = PROVIDER_PROBE_TIMEOUT_MS;
export const LOCAL_PROBE_SECONDS = `${LOCAL_PROBE_TIMEOUT_MS / 1000} s`;
/** Read once: whether this preflight runs in a container, where the loopback is the container's (startsDegraded). */
const IN_CONTAINER = inContainer();
/** The three spellings an operator reaches for, in the remedy's own words: the two host aliases, and the stack's own service. */
const HOST_ALIASES = "http://host.containers.internal:11434/v1 under podman or http://host.docker.internal:11434/v1 under Docker";
const STACK_OWN = "http://ollama:11434/v1 with --profile local-models";
const HOST_SPELLINGS = `an Ollama on the host is ${HOST_ALIASES}, and the stack's own is ${STACK_OWN}`;
/**
 * What went wrong at the connection, in words, from Bun's error for it — and
 * what the first capture would have done there, which differs by kind: a
 * refusal or an unresolved name fails it in milliseconds; a silent endpoint
 * (a SYN dropped, a listener that never answers) holds it for the whole
 * request budget (first review pass). Resolution is judged by the syscall,
 * not one code: ENOTFOUND is the common case, and a resolver that answers
 * ETIMEOUT or EAI_AGAIN inside the probe's window is the same finding with
 * its code shown; a resolver stalled past the window reads as the timeout
 * kind, which is why that kind says "up to" — measured on Linux, Bun's fetch
 * reports a blackholed resolver as `getaddrinfo ETIMEOUT` at about 2.5 s
 * (second review pass). "Up to" is one request budget, the default path: with
 * OB1_CHUNK_CONTEXT=on a windowed capture spends a blurb budget first, then
 * the embedding's (third review pass).
 */
export function probeFailure(e: unknown): { kind: ProbeKind; why: string; then: string } {
  const err = e as Error & { code?: string | number; syscall?: string };
  const code = String(err.code ?? "");
  const fast = "the first capture would fail on it in milliseconds";
  if (err.name === "TimeoutError") return { kind: "silent", why: `no HTTP answer in ${LOCAL_PROBE_SECONDS}`, then: "the first capture would wait on it, up to the whole request timeout (OB1_LLM_TIMEOUT), and then fail" };
  if (err.syscall === "getaddrinfo" || code === "ENOTFOUND") return { kind: "unresolved", why: `the name does not resolve${code && code !== "ENOTFOUND" ? ` (${code})` : ""}`, then: fast };
  if (code === "ConnectionRefused" || code === "ECONNREFUSED") return { kind: "refused", why: "the connection was refused", then: fast };
  // No route to it: a LAN box asleep or booting behind a router that says so
  // at once (an on-link one is silent instead). The runtime's providerDown
  // counts both an outage, so the start does too (review pass 1).
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return { kind: "unroutable", why: `there is no route to it (${code})`, then: fast };
  // Accepted and closed with no HTTP: an https endpoint dialled as http, or a
  // listener that is not HTTP at all. Bun's message ends in advice about its
  // own `verbose` option, which is nothing to an operator (fifth review pass).
  if (code === "ECONNRESET") return { kind: "reset", why: "the connection was accepted and closed with no HTTP answer, as an https endpoint dialled as http does", then: fast };
  // Something answered and its certificate was refused; the server's own
  // calls fail the same way, and pass under the same trust (fifth review pass).
  if (/CERT|SSL|TLS/i.test(code) || /certificate/i.test(err.message)) return { kind: "tls", why: `its TLS certificate is not trusted (${code || err.message})`, then: "every capture would fail the same way" };
  return { kind: "other", why: err.message.replace(/\.?\s*For more information.*$/s, ""), then: fast };
}
/** The hostname of a base URL, lower-cased as the URL parser leaves it; "" for a value that is not a URL (which isLocalEndpoint already calls not local). */
export function hostnameOf(base: string): string {
  try { return new URL(base).hostname.toLowerCase(); } catch { return ""; }
}
/** The remedy for the hostname's kind: which of the three spellings this one is, and what it needs. */
function probeRemedy(base: string, knob: string): string {
  const host = hostnameOf(base);
  if (LOCAL_PROVIDER_SERVICES.includes(host)) {
    return `\`${host}\` is the local-models profile's service and exists only under it: start the stack with --profile local-models, or set ${knob} to an Ollama on the host (${HOST_ALIASES}) or to a hosted provider with a key.`;
  }
  if (isLoopback(host)) {
    return `Inside a container ${host} is the container itself, not the host: ${HOST_SPELLINGS}. From a shell on the host, start the provider or fix the port in ${knob}.`;
  }
  if (host === "host.docker.internal" || host === "host.containers.internal") {
    return `Nothing on the host answers at that port, or this runtime does not provide the name: podman writes both names; Docker Desktop only host.docker.internal; Docker on Linux neither unless extra_hosts host-gateway is set, and deploy/compose.yaml sets it for host.docker.internal. Start the provider on the host and name it in ${knob} (${HOST_ALIASES}), or use the stack's own (${STACK_OWN}). On Linux Docker the alias is the host's bridge address, so an Ollama there must listen on it, not only on 127.0.0.1 (OLLAMA_HOST; SETUP.md).`;
  }
  return `Start the provider at that address or fix the host and port in ${knob}; ${HOST_SPELLINGS}.`;
}
const TLS_REMEDY = "Serve it over http:// on the box, or trust its issuer for the server (NODE_EXTRA_CA_CERTS=<ca.pem>); NODE_TLS_REJECT_UNAUTHORIZED=0 disables the check for every call the server makes.";
/**
 * Whether NO_PROXY / no_proxy exempts this base, by the rule Bun 1.4's fetch
 * applies (measured by SMD-2050's seventh review pass): `*` exempts every
 * host; an entry exempts its own host and every subdomain of it, with or
 * without a leading dot (`internal`, `.internal` and `b.internal` all exempt
 * `a.b.internal`); an entry with a port exempts only that port. Not matched,
 * as Bun does not: `*.internal`, CIDR ranges, `localhost` for 127.0.0.1.
 */
function noProxyExempts(base: string): boolean {
  let url: URL;
  try { url = new URL(base); } catch { return false; }
  const host = url.hostname.toLowerCase();
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const entries = [process.env.NO_PROXY, process.env.no_proxy].flatMap((v) => (v ?? "").split(",")).map((e) => e.trim().toLowerCase()).filter(Boolean);
  return entries.some((entry) => {
    if (entry === "*") return true;
    const at = entry.lastIndexOf(":");
    const [name, wantPort] = at > 0 && /^\d+$/.test(entry.slice(at + 1)) ? [entry.slice(0, at), entry.slice(at + 1)] : [entry, null];
    const bare = name.replace(/^\./, "");
    return (host === bare || host.endsWith(`.${bare}`)) && (wantPort === null || wantPort === port);
  });
}
/**
 * The proxy variable Bun's fetch reads for this base — HTTP_PROXY/http_proxy
 * for http, HTTPS_PROXY/https_proxy for https — or null, also when NO_PROXY
 * exempts the base (noProxyExempts). Loopback and private addresses go
 * through it too unless exempted, and so does every call the server makes, so
 * a failure here is the route's before it is the endpoint's; podman forwards
 * the host's proxy variables into containers by default (fifth review pass).
 */
export function proxyKnobFor(base: string): string | null {
  if (noProxyExempts(base)) return null;
  const names = base.startsWith("https:") ? ["HTTPS_PROXY", "https_proxy"] : ["HTTP_PROXY", "http_proxy"];
  return names.find((n) => process.env[n]) ?? null;
}
/**
 * The name, resolved before anything is dialled, under the same bound as the
 * connection. Judged apart because on a GitHub runner the first run of PR #138
 * read the unknown `ollama` name as the TIMEOUT kind — the resolver took
 * longer than the probe's window to say NXDOMAIN, so the fetch aborted first —
 * and a resolver that never answers deserves its own words either way. An IP
 * literal resolves to itself. `Bun.dns.lookup` is the resolver the suite asks
 * too, so the two agree by construction (caught: CI, PR #138).
 */
export async function resolveFirst(host: string): Promise<{ why: string; then: string } | null> {
  if (!host || /^[\d.]+$/.test(host) || host.startsWith("[")) return null;
  const outcome = await Promise.race([
    Bun.dns.lookup(host).then(() => null, (e) => (e as Error & { code?: string })),
    Bun.sleep(LOCAL_PROBE_TIMEOUT_MS).then(() => "stall" as const),
  ]);
  if (outcome === null) return null;
  if (outcome === "stall") return { why: `the name does not resolve within ${LOCAL_PROBE_SECONDS} — the resolver did not answer`, then: "the first capture would wait on the resolver, up to its request timeout (OB1_LLM_TIMEOUT), and then fail" };
  const code = String(outcome.code ?? "").replace(/^DNS_/, "");
  return { why: `the name does not resolve${code && code !== "ENOTFOUND" ? ` (${code})` : ""}`, then: "the first capture would fail on it in milliseconds" };
}
export async function check(ctx: Context): Promise<void> {
  const { add, embEndpoint, chatEndpoint, chatIsOwn, localEmbeddings, localChat, reprobe: REPROBE } = ctx;
  /**
   * What the server does while this endpoint does not answer, for a row that
   * warns rather than fails: a name that resolves with nothing answering is a
   * provider not up yet — Ollama on the host started after the stack, the
   * profile's container still starting — and the brain serves degraded meanwhile
   * (SMD-2888, SMD-2891) rather than restart-looping on a failed preflight
   * (SMD-2890). The embeddings row names the re-probe that ends it, and the
   * tags too when the chat calls share its base (no chat row of their own); the
   * chat row's state is per capture, so it ends when a capture's call is
   * answered. A silent endpoint costs each call its wait first (review pass 1).
   */
  const SILENT_WAIT = "each first waiting on it up to the request timeout (OB1_LLM_TIMEOUT)";
  const DEGRADED = {
    embeddings: (silent: boolean) =>
      `the server starts degraded — until it answers, a capture lands without its vector${chatIsOwn && chatEndpoint.base !== embEndpoint.base ? "" : " and untagged (no topics, no type)"} and a search answers by exact matches${silent ? `, ${SILENT_WAIT}` : ""}, and its keyed /health and brain_info say the provider is unreachable; ${REPROBE.intervalS > 0 ? `it re-probes every ${REPROBE.intervalS} s (OB1_PROVIDER_REPROBE_INTERVAL) and leaves degraded when it answers` : "OB1_PROVIDER_REPROBE_INTERVAL is off, so after its probe at start it leaves degraded on the first call that is answered"}`,
    chat: (silent: boolean) =>
      `the server starts — until it answers, a capture lands untagged (no topics, no type)${silent ? `, ${SILENT_WAIT}` : ""}; the first capture it answers is tagged again`,
  };
  async function probeLocal(row: string, at: ProviderEndpoint, knob: string, degraded: (silent: boolean) => string): Promise<void> {
    const started = performance.now();
    // Userinfo is not in the base (embed.ts takes it out, for the endpoint's
    // Basic header when there is no key) and this probe sends no credential, so
    // neither the request nor the log carries it; shownBase marks it `***@`,
    // maskUrl's shape for the DATABASE_URL row (fifth review pass; SMD-2885).
    const shown = shownBase(at);
    const unresolved = await resolveFirst(hostnameOf(at.base));
    if (unresolved) {
      add(row, "fail", `nothing answers at ${shown} — ${unresolved.why} (GET /models, ${LOCAL_PROBE_SECONDS} timeout); ${unresolved.then}`, probeRemedy(at.base, knob));
      return;
    }
    try {
      // No redirects followed: a 3xx is an answer from THIS address, and
      // following one would judge — and dial — wherever it points, off the box
      // included, under a row that names the base (first review pass).
      const r = await fetch(`${at.base}/models`, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(LOCAL_PROBE_TIMEOUT_MS) });
      await r.body?.cancel();
      const ms = Math.max(1, Math.round(performance.now() - started));
      // A redirect is an answer from this address, but the brain's calls follow none (SMD-2908): if they are redirected
      // too, each fails. A warning, not a failure: /models may redirect where the calls do not, which --deep tells.
      if (isRedirect(r.status)) {
        const to = r.headers.get("location");
        add(row, "warn", `${shown} answers with a redirect — HTTP ${r.status} to GET /models${to ? `, to ${shownLocation(to, `${at.base}/models`)}` : ""}, in ${ms} ms; the brain's calls follow no redirect (SMD-2908), so if they are redirected too, each fails`,
            `Set ${knob} to where it points, or run --deep to see whether the calls are redirected.`);
        return;
      }
      // An outage's status (5xx, 408, 429) is the provider there and not ready — a
      // server still loading, a proxy whose backend is down: the runtime's probe
      // reads it as an outage, so the start does too (review pass 2).
      if (r.status >= 500 || r.status === 408 || r.status === 429) {
        add(row, "warn", `${shown} answers, but not yet — HTTP ${r.status} to GET /models in ${ms} ms; ${degraded(false)}`,
            "Wait for it, or read its log for why it answers that; the server needs no restart.");
        return;
      }
      add(row, "ok", `${shown} answers — HTTP ${r.status} to GET /models in ${ms} ms; what it serves is checked under --deep`);
    } catch (e) {
      const { kind, why, then } = probeFailure(e);
      const proxy = proxyKnobFor(at.base);
      const host = hostnameOf(at.base);
      const lead = kind === "tls" ? `${shown} answers, but ${why}` : `nothing answers at ${shown} — ${why}`;
      const route = proxy ? `; ${proxy} is set, so this call and every one the server makes go through that proxy unless NO_PROXY names ${host}` : "";
      // Resolved, dialled, and nothing there yet: a provider not up yet, which
      // the server outlasts degraded (SMD-2890); what is and is not, and why,
      // is startsDegraded's. A name that does not resolve fails above.
      // In a container the loopback is judged by what the name resolved to as well: an /etc/hosts alias for 127.0.0.1 is the container too (review pass 2).
      const addresses = IN_CONTAINER ? await Bun.dns.lookup(host).then((rs) => rs.map((r) => r.address), () => [] as string[]) : [];
      if (startsDegraded(kind, { host, proxy: proxy !== null, container: IN_CONTAINER, addresses })) {
        add(row, "warn", `nothing answers at ${shown} yet — ${why} (GET /models, ${LOCAL_PROBE_SECONDS} timeout); ${degraded(kind === "silent")}`,
            `Start the provider if it is not running; the server needs no restart. If it is running, or nothing is meant to answer there: ${probeRemedy(at.base, knob)}`);
        return;
      }
      // Failed only for being in a container: the loopback there is the container's own, where nothing will start.
      const ownLoopback = !proxy && startsDegraded(kind, { host, proxy: false, container: false });
      const own = ownLoopback ? `; this is a container, and ${host} in it is the container itself, where nothing will start answering unless it shares another's network (a pod, network_mode)` : "";
      add(row, "fail", `${lead} (GET /models, ${LOCAL_PROBE_SECONDS} timeout)${route}${own}; ${then}`,
          (proxy ? `Add ${host} to NO_PROXY (and no_proxy) for the server, or unset ${proxy} for it. Otherwise: ` : "") + (kind === "tls" ? TLS_REMEDY : probeRemedy(at.base, knob)));
    }
  }
  // Local is the credential rule's union (SMD-2893): a declared endpoint is
  // dialled under any name — a second Ollama container, a LAN host — so one not
  // up yet starts degraded as a loopback does, and the server's re-probe
  // (probeable, provider-health.ts) reads the same rule the row promises.
  if (localEmbeddings) await probeLocal("provider endpoint", embEndpoint, "OB1_LLM_BASE_URL", DEGRADED.embeddings);
  // A chat endpoint at the same base is the same socket: one probe, unless only
  // the chat endpoint is local there — its own key and OB1_CHAT_LOCAL beside an
  // undeclared embeddings endpoint under a name not local — when the chat row is
  // that socket's. Its own local base is its own row, so a down chat server
  // fails by its own name.
  if (chatIsOwn && localChat && (chatEndpoint.base !== embEndpoint.base || !localEmbeddings)) await probeLocal("chat endpoint", chatEndpoint, "OB1_CHAT_BASE_URL", DEGRADED.chat);
}
