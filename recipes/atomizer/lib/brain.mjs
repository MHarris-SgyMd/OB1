/**
 * brain.mjs — the atomizer's Gmail tools reach the brain through its REST core (SMD-2140), as the
 * editorial-policy auditor does: rest-client over BRAIN_URL, each call under BRAIN_KEY. No table is read or
 * written here: every read and write is a core operation, so the brain's keys, scopes and audit cover them.
 *
 * Run under Bun: rest-client is TypeScript, which Bun imports as it is.
 */

import { createHash } from "node:crypto";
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
  // A key no header can carry is said here, once, for every call alike (review pass 3: whoami said a TypeError), by
  // rest-client's own rule, its `headerSafe` (review pass 4: a stricter one refused keys a header carries).
  if (!/^[\t\x20-\x7e\x80-\xff]+$/.test(key) || /^[ \t]|[ \t]$/.test(key)) {
    throw new Error("BRAIN_KEY is no value a header carries as written (not shown): tab, printable ASCII and U+0080–U+00FF alone, no space or tab at either end");
  }
  let rest;
  try {
    rest = createRestClient({ baseUrl: url, timeoutMs: TIMEOUT_MS, ...(fetch ? { fetch } : {}) });
  } catch {
    throw new Error("BRAIN_URL is not a usable URL (not shown): an http or https origin, or an origin and a path, with no query, fragment or credentials");
  }
  if (unencrypted(url)) warn("warning: BRAIN_URL is plain http to a host that is not this machine, so the key travels unencrypted; use https, or a tunnel");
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
        // The calls' own bound: without one, a stalled core held a live run before its first write (review pass 3).
        r = await rest.raw.GET("/v1/whoami", { headers: { "x-brain-key": key }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch (e) {
        throw new Error(`whoami: the brain's REST core at BRAIN_URL (not shown) did not answer (${e?.name ?? "error"})`);
      }
      if (!r.response.ok) throw Object.assign(new Error(said("whoami", { status: r.response.status, body: r.error ?? null })), { code: r.error?.code ?? null, status: r.response.status });
      return Array.isArray(r.data?.operations) ? r.data.operations : [];
    },
  };
}

/** A count flag's value: digits only (review pass 3: `--limit=five` ran with no limit, `--limit=-1` with none). */
export function wholeNumber(flag, raw) {
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} takes a whole number, not ${JSON.stringify(String(raw).slice(0, 20))}`);
  return Number(raw);
}

/**
 * A date flag's value: an ISO date, or a date and time, that names a real day (review pass 3: `2026-02-30` ran as
 * March 2nd, `1` as 2001).
 */
export function isoDate(flag, raw) {
  // A time carries its zone (review pass 4: one without was read as this machine's local time).
  const m = /^(\d{4})-(\d{2})-(\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/.exec(raw);
  const day = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
  if (!m || !day || day.toISOString().slice(0, 10) !== raw.slice(0, 10) || Number.isNaN(Date.parse(raw))) {
    throw new Error(`${flag} takes an ISO date such as 2026-04-20 (or a date and time with its zone, 2026-04-20T10:00Z), not ${JSON.stringify(String(raw).slice(0, 30))}`);
  }
  return raw;
}

/** Where a warning goes: stderr, so a report piped from stdout stays clean. The suites replace it. */
export const WARN = { to: (line) => console.error(line) };
const warn = (line) => WARN.to(line);

/** Plain http to a host that is not this machine (a loopback name or address): the key would cross a network in clear. */
export function unencrypted(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== "http:") return false;
  // Loopback in each spelling (review pass 4: 0.0.0.0, a mapped 127 and a trailing dot warned).
  const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  return !(host === "localhost" || host.endsWith(".localhost") || /^127\./.test(host) || host === "::1" || host === "0.0.0.0"
    || /^::ffff:(127\.|7f[0-9a-f]{2}:)/.test(host));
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
 * metadata `key` it names, its issues' paths (the REST core sends each as one joined string) — never a value. No
 * message is said, not even a fault's: one can quote the input; the brain's log holds it. A route no one serves — a
 * 404 with no code (the proxy's), the core's NO_ROUTE, or a 405 (a BRAIN_URL naming /mcp) — says where to look. Never
 * the key or the URL.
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
  const unserved = (answer?.status === 404 && (!code || code === "NO_ROUTE")) || answer?.status === 405;
  const route = unserved ? " (no such route: is the brain's /api on, and does BRAIN_URL end in /api, not /api/v1 or /mcp?)" : "";
  return `${name}: ${answer?.status ?? "no status"}${code ? ` ${code}` : ""}${parts.length ? ` (${parts.join("; ")})` : ""}${route}`;
}

/** An operation's value, or a thrown error that says the refusal (its `code` on the error, for a caller to branch on). */
export async function value(brain, name, input) {
  const a = await brain.call(name, input);
  // The refusal's issues ride the error for a caller to read (never printed: their messages can quote a value).
  if (!a.ok) throw Object.assign(new Error(said(name, a)), { code: a.body?.code ?? null, status: a.status, issues: Array.isArray(a.body?.issues) ? a.body.issues : [] });
  return a.body;
}

/**
 * Whether a refusal is a brain's that does not know `field`: its strict input parse names an unrecognized key, with
 * no path (the issue `{path: "", message: 'Unrecognized key: "field"'}`), in that wording. A refusal AT the field is
 * this brain refusing the value, not the field (review pass 1 of SMD-5432: the walk looked for that one, which no
 * older brain sends, and so never fell back); one at no path naming the field for another reason is no older brain
 * either (review pass 2).
 */
export function unknownField(err, field) {
  return err?.code === "REFUSED_INPUT" && (err.issues ?? []).some((i) => i?.path === "" && typeof i?.message === "string"
    && /^Unrecognized keys?:/.test(i.message) && i.message.includes(`"${field}"`));
}

/**
 * An atom's client_key: a UUID, as the core requires, derived from the old thought's id and the atom's index — the
 * SHA-1 of `re-atomize:<old id>#<index>` shaped as a version-5 UUID — so a re-run asks for the same key.
 */
export function atomKey(oldId, index) {
  const h = createHash("sha1").update(`re-atomize:${oldId}#${index}`).digest("hex");
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Whether a thought naming `oldId` in `re_atomized_from` is the re-atomizer's own atom of it: two atoms or more, its
 * index one of them, and the client_key the core recorded at its capture the one atomKey gives for that index. The
 * core sets a client_key only through capture's own argument, and refuses one from a key that cannot read; so a
 * thought another key planted with `re_atomized_from` is not taken for an atom (review pass 3: a capture-only key's
 * one-atom "set" had the operator's run delete the mail it named).
 */
export function ownAtom(oldId, t) {
  const g = t?.metadata?.gmail;
  const index = Number(g?.atom_index), count = Number(g?.atom_count);
  if (!Number.isInteger(index) || !Number.isInteger(count) || count < 2 || index < 0 || index >= count) return false;
  return t.metadata?.client_key === atomKey(oldId, index);
}

/**
 * An earlier run's atoms of one thought (each with `metadata.gmail.atom_index` / `atom_count`), in their order, when
 * they are its whole set: one atom of each index, all of one count. Null when they are not: a run stopped between its
 * captures, or atoms of two runs. The re-atomizer finishes a whole set; the audit counts both kinds. The callers pass
 * only ownAtom's atoms.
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
 * The thoughts whose metadata holds one of `holding`'s keys at its top level: each key walked in turn through
 * list_thoughts' `has_metadata` (SMD-5432), oldest first, each thought yielded once; every thought when `holding` is
 * empty. A walk sees each thought that stood when it began once (list_thoughts' keyset), and one captured meanwhile at
 * the end. A brain whose list_thoughts predates `has_metadata` refuses it: the walk then reads every thought, said once
 * through `log`, and the callers' own tests keep the ones they want, as they did before the filter.
 */
export async function* thoughts(brain, { holding = [] } = {}, log = () => {}) {
  if (!holding.length) {
    yield* pages(brain, {});
    return;
  }
  const seen = new Set();
  for (const key of holding) {
    try {
      for await (const t of pages(brain, { has_metadata: key })) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        yield t;
      }
    } catch (err) {
      if (seen.size || !unknownField(err, "has_metadata")) throw err;
      log("this brain's list_thoughts takes no has_metadata (it predates SMD-5432): reading every thought instead");
      yield* pages(brain, {});
      return;
    }
  }
}

/** list_thoughts' pages under `filter`, oldest first, paged on its cursor until the core gives none: one call a page. */
async function* pages(brain, filter) {
  let after;
  for (;;) {
    const page = await value(brain, "list_thoughts", { limit: WALK.page, sort: "oldest", ...filter, ...(after ? { after } : {}) });
    for (const t of page.thoughts ?? []) yield t;
    if (!page.cursor) return;
    after = page.cursor;
  }
}

/**
 * A walked thought with its text whole: list_thoughts cuts a long text to its start and says so in `cut` (SMD-3251),
 * and fetch returns it whole. As it came where nothing was cut (a brain before the bound among them); null where it is
 * gone. Asked before a text is split or counted, never for each thought of a walk.
 */
export async function whole(brain, t) {
  if (!t.cut) return t;
  try {
    const { cut: _cut, whole: _path, ...rest } = t;
    return { ...rest, content: (await value(brain, "fetch", { id: t.id })).text };
  } catch (err) {
    if (err.code === "NOT_FOUND") return null;
    throw err;
  }
}

/** A thought's Gmail metadata — the `gmail` object gmail-smart-pull's records carry — or null for a thought of another source. */
export function gmailOf(thought) {
  const g = thought?.metadata?.gmail;
  return g && typeof g === "object" && !Array.isArray(g) ? g : null;
}
