/**
 * brain.mjs — the atomizer's Gmail tools reach the brain through its REST core (SMD-2140), as the
 * editorial-policy auditor does: rest-client over BRAIN_URL, each call under BRAIN_KEY. No table is read or
 * written here: every read and write is a core operation, so the brain's keys, scopes and audit cover them.
 *
 * Run under Bun: rest-client is TypeScript, which Bun imports as it is.
 */

import { createRestClient } from "../../../rest-client/index.ts";

/** How long one call may take before it is said unanswered. */
const TIMEOUT_MS = 120_000;

/**
 * The brain's REST core as this run reaches it, and the key it calls with: refused (thrown) when either is unset or
 * BRAIN_URL is no usable URL. Neither value is ever printed: a URL can carry a key in its query.
 *
 * `fetch` is the suites': the REST app's own, in place of the network.
 */
export function brainFromEnv(env, { fetch } = {}) {
  const url = env.BRAIN_URL ?? "";
  const key = env.BRAIN_KEY ?? "";
  if (!url || !key) throw new Error("BRAIN_URL and BRAIN_KEY must be set: the brain's REST core, and a key for it");
  let rest;
  try {
    rest = createRestClient({ baseUrl: url, timeoutMs: TIMEOUT_MS, ...(fetch ? { fetch } : {}) });
  } catch {
    throw new Error("BRAIN_URL is not a usable URL (not shown): an http or https origin, or an origin and a path, with no query, fragment or credentials");
  }
  return {
    /** One operation's answer, refused or not; a call that got no answer throws, naming the operation alone. */
    async call(name, input) {
      try {
        return await rest.call(name, input, { key });
      } catch (e) {
        throw new Error(`${name}: the brain's REST core at BRAIN_URL (not shown) did not answer (${e?.name ?? "error"})`);
      }
    },
    /** The operations the key may call, as `GET /v1/whoami` lists them: a live run asks before its first write. */
    async operations() {
      let r;
      try {
        r = await rest.raw.GET("/v1/whoami", { headers: { "x-brain-key": key } });
      } catch (e) {
        throw new Error(`whoami: the brain's REST core at BRAIN_URL (not shown) did not answer (${e?.name ?? "error"})`);
      }
      if (!r.response.ok) throw Object.assign(new Error(said("whoami", { status: r.response.status, body: r.error ?? null })), { code: r.error?.code ?? null, status: r.response.status });
      return Array.isArray(r.data?.operations) ? r.data.operations : [];
    },
  };
}

/**
 * The operations of `names` the key may not call, asked of the brain once (review pass 2: a read key's live run sent a
 * mail to the model before its first write was refused); null where the brain cannot say (a suite's wrapper).
 */
export async function notCallable(brain, names) {
  if (typeof brain.operations !== "function") return null;
  const ops = new Set(await brain.operations());
  return names.filter((n) => !ops.has(n));
}

/**
 * An answer's words for a refusal or a fault: its status and code, and a refusal's fixed words — its `problem`, the
 * metadata `key` it names, its issues' paths (a joined string from the REST core, review pass 2) — never a value (review
 * pass 1: a REST refusal carries those, not a message, and the line said only its code). No message is said, a fault's
 * neither: one can quote the input (review pass 2); the brain's log holds it. A 404 with no code is a route the proxy
 * does not serve, said so. Never the key or the URL.
 */
export function said(name, answer) {
  const body = answer?.body && typeof answer.body === "object" ? answer.body : {};
  const word = (v) => (typeof v === "string" && /^[\w.:-]{1,80}$/.test(v) ? v : null);
  const parts = [];
  if (word(body.problem)) parts.push(`problem ${body.problem}`);
  if (word(body.key)) parts.push(`key ${body.key}`);
  const pathOf = (i) => (typeof i?.path === "string" ? i.path : Array.isArray(i?.path) ? i.path.join(".") : null);
  const paths = Array.isArray(body.issues) ? body.issues.map(pathOf).filter((p) => p && word(p)).slice(0, 5) : [];
  if (paths.length) parts.push(`at ${paths.join(", ")}`);
  const code = word(body.code);
  const route = answer?.status === 404 && !code ? " (no such route: is the brain's /api on, and does BRAIN_URL end in /api?)" : "";
  return `${name}: ${answer?.status ?? "no status"}${code ? ` ${code}` : ""}${parts.length ? ` (${parts.join("; ")})` : ""}${route}`;
}

/** An operation's value, or a thrown error that says the refusal (its `code` on the error, for a caller to branch on). */
export async function value(brain, name, input) {
  const a = await brain.call(name, input);
  if (!a.ok) throw Object.assign(new Error(said(name, a)), { code: a.body?.code ?? null, status: a.status });
  return a.body;
}

/**
 * An earlier run's atoms of one thought (each with `metadata.gmail.atom_index` / `atom_count`), in their order, when
 * they are its whole set: one atom of each index, all of one count. Null when they are not: a run stopped between its
 * captures, or atoms of two runs. The re-atomizer finishes a whole set; the audit counts both kinds.
 */
export function wholeSet(atoms) {
  if (!atoms?.length) return null;
  const place = (a) => ({ index: Number(a.metadata?.gmail?.atom_index), count: Number(a.metadata?.gmail?.atom_count) });
  const count = place(atoms[0]).count;
  const sorted = [...atoms].sort((a, b) => place(a).index - place(b).index);
  return sorted.length === count && sorted.every((a, i) => place(a).index === i && place(a).count === count) ? sorted : null;
}

/** The walk's page: list_thoughts' largest, a thousand. `page` is the suites', to page a small brain. */
export const WALK = { page: 1000 };

/**
 * Every thought in the brain, oldest first, a page at a time, paged on its cursor until the core gives none: a walk
 * sees each thought that stood when it began once (list_thoughts' keyset), and one captured meanwhile at the end.
 * No REST read selects thoughts by metadata, so the Gmail tools walk them all and keep the Gmail ones (the maintainer's
 * choice, 2026-12-17): one call a thousand thoughts.
 */
export async function* thoughts(brain) {
  let after;
  for (;;) {
    const page = await value(brain, "list_thoughts", { limit: WALK.page, sort: "oldest", ...(after ? { after } : {}) });
    for (const t of page.thoughts ?? []) yield t;
    if (!page.cursor) return;
    after = page.cursor;
  }
}

/** A thought's Gmail metadata — the `gmail` object gmail-smart-pull's records carry — or null for a thought of another source. */
export function gmailOf(thought) {
  const g = thought?.metadata?.gmail;
  return g && typeof g === "object" && !Array.isArray(g) ? g : null;
}
