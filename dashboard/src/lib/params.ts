// Reading the operator views' addresses (SMD-2280 PR 2b): each value as the
// core takes it, or absent, so nothing unreadable reaches the core — the same
// rules browse.ts holds for its own. Pure and shared by the loads and the
// pages: nothing here reads the session or the environment.

/** A whole number from `min` to `max`, or `fallback` when the address holds none or another. */
export function wholeIn(params: URLSearchParams, name: string, min: number, max: number, fallback: number): number {
	const n = Number(params.get(name));
	return params.has(name) && Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

/** Free text: trimmed, cut at `max`, and without NUL, which no Postgres text holds (the core's 500, SMD-2534); empty is unset. */
export function textIn(params: URLSearchParams, name: string, max: number): string | undefined {
	const t = params.get(name)?.replaceAll('\0', '').trim();
	return t ? t.slice(0, max) : undefined;
}

/** An audit row's id: the change feed's cursor, the row a previous page ended with (the core's `since` takes one, parseSince). */
const AUDIT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The change feed's cursor as an address gives it: trimmed, as the core trims a `since` (parseSince), then asked for
 * an audit row's id and lower-cased as the core reads one; undefined where it is none, so the page starts again.
 * Asked untrimmed, white space at its edge, as a pasted or templated link carries it, opened the newest changes with
 * the damaged address kept, where the core reads the same text to its page (SMD-4836). The thoughts, settled parts and
 * proposals pages read theirs by browse.ts's cursorIn, which trims the same way before a shape of its own (the
 * proposals page since SMD-3303).
 */
export function changeCursorIn(v: string | null | undefined): string | undefined {
	const t = (v ?? '').trim();
	return AUDIT_ID.test(t) ? t.toLowerCase() : undefined;
}

/** `v` when it is one of `words`, else null: a word any write key writes, kept only when the tool would print it (render.ts's oneOf). */
export function wordOf(words: readonly string[], v: string | null | undefined): string | null {
	return v != null && words.includes(v) ? v : null;
}

/** One of `words`, or `fallback`. */
export function wordIn<const W extends readonly string[]>(params: URLSearchParams, name: string, words: W, fallback: W[number]): W[number] {
	const v = params.get(name);
	return v !== null && (words as readonly string[]).includes(v) ? (v as W[number]) : fallback;
}

/** The address of `path` with `values` set, leaving out each one unset or equal to its default in `defaults`. */
export function addressOf(path: string, values: Record<string, string | number | boolean | string[] | undefined>, defaults: Record<string, string | number | boolean> = {}): string {
	const p = new URLSearchParams();
	for (const [k, v] of Object.entries(values)) {
		if (v === undefined || v === false || v === defaults[k]) continue;
		if (Array.isArray(v)) for (const each of v) p.append(k, each);
		else p.set(k, v === true ? '1' : String(v));
	}
	const s = p.toString();
	return s ? `${path}?${s}` : path;
}
