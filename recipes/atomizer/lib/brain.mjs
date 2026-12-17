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
  };
}

/**
 * An answer's words for a refusal or a fault: its status and code; a refusal's fixed words — its `problem`, the metadata
 * `key` it names, its issues' paths — never a value (review pass 1: a REST refusal carries those, not a message, and
 * the line said only its code); and a fault's message. Never the key or the URL.
 */
export function said(name, answer) {
  const body = answer?.body && typeof answer.body === "object" ? answer.body : {};
  const word = (v) => (typeof v === "string" && /^[\w.:-]{1,80}$/.test(v) ? v : null);
  const parts = [];
  if (word(body.problem)) parts.push(`problem ${body.problem}`);
  if (word(body.key)) parts.push(`key ${body.key}`);
  const paths = Array.isArray(body.issues) ? body.issues.map((i) => (Array.isArray(i?.path) ? i.path.join(".") : null)).filter((p) => p && word(p)).slice(0, 5) : [];
  if (paths.length) parts.push(`at ${paths.join(", ")}`);
  const code = word(body.code);
  const message = typeof body.message === "string" ? body.message.slice(0, 300) : null;
  return `${name}: ${answer?.status ?? "no status"}${code ? ` ${code}` : ""}${parts.length ? ` (${parts.join("; ")})` : ""}${message ? ` — ${message}` : ""}`;
}

/** An operation's value, or a thrown error that says the refusal (its `code` on the error, for a caller to branch on). */
export async function value(brain, name, input) {
  const a = await brain.call(name, input);
  if (!a.ok) throw Object.assign(new Error(said(name, a)), { code: a.body?.code ?? null, status: a.status });
  return a.body;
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
