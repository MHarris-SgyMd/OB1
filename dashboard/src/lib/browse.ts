// The browse view's address (SMD-2280 PR 2a): its filters, sort, page size and
// place are the URL's query, so a page is a link — shared, reloaded, or gone back
// to with the browser's Back. Pure and shared by the server's load and the page:
// nothing here reads the session or the environment.

/** The trust words, highest first: what `said_by` and `min_trust` take (server-portable/core/filter.ts SAID_BY, TRUST). */
export const TRUST_WORDS = ['operator', 'agent', 'ingested'] as const;
export type TrustWord = (typeof TRUST_WORDS)[number];

/** The page sizes the menu offers; the address takes any whole number to PAGE_MAX (a link, or the smoke's page of one). */
export const PAGE_SIZES = [10, 25, 50, 100] as const;
export const DEFAULT_PAGE_SIZE = 25;
/** The largest page: the core takes 1–1000, and a page is read whole into the browser. */
export const PAGE_MAX = 100;

/**
 * How many cursors back the address keeps: each is at most 512 characters
 * (the core's bound, SMD-2995) and about 110 in practice, so twenty stay well
 * inside a request line. Past them, Previous works to the twentieth page back,
 * then gives way to First page (`cut`), which always works.
 */
export const TRAIL_MAX = 20;

/**
 * The longest free-text filter kept from the address: `actor` at the core's
 * own bound, 200; a type, topic or person, which the core matches exactly at
 * any length, at 2,000 — a longer one cut would match nothing (review pass 2:
 * a 307-character topic found nothing). The visitor's own address meets the
 * GUI's server's request-line limit first (about 16 kB: some 1,780 characters
 * of a CJK filter, percent-encoded), a 431; the core's call is shorter.
 */
const ACTOR_MAX = 200;
const TEXT_MAX = 2000;

/** The view's state, read from the address: every filter as the core takes it, absent when unset or unreadable. */
export type BrowseQuery = {
	type?: string;
	topic?: string;
	person?: string;
	actor?: string;
	said_by?: TrustWord;
	min_trust?: TrustWord;
	days?: number;
	/** A key the thought's metadata holds at its top level, whatever its value (SMD-5527): sent as given, for the core's rule. */
	has_metadata?: string;
	sort: 'newest' | 'oldest';
	limit: number;
	/** The cursor this page starts after, as the previous page gave it; absent on the first page. */
	after?: string;
	/** The cursors of the pages before this one, oldest first: Previous is the last of them, or the first page. */
	trail: string[];
	/** The trail was cut at TRAIL_MAX: the pages before its oldest are lost, so with it spent there is no Previous, only First page (review pass 1). */
	cut: boolean;
};

/** The filters alone, for the form and for the links that keep them. */
export const FILTER_KEYS = ['type', 'topic', 'person', 'actor', 'said_by', 'min_trust', 'days', 'has_metadata'] as const;

/**
 * The core's rule for a metadata key (server-portable/core/schemas.ts, list_thoughts' `has_metadata`): 1–64 printable
 * ASCII characters, no space. Not applied to what is sent (the core applies it, and its refusal is the page's words);
 * read by the way back from a refusal, which leaves out a key the core would refuse again (restart.ts).
 */
export const METADATA_KEY = /^[!-~]{1,64}$/;

/**
 * A free-text filter: trimmed, cut at TEXT_MAX, and without NUL, which no
 * Postgres text holds (the core's 500 for one is SMD-2534); empty is unset.
 */
const text = (v: string | null, max = TEXT_MAX) => {
	const t = v?.replaceAll('\0', '').trim();
	return t ? t.slice(0, max) : undefined;
};
const trust = (v: string | null): TrustWord | undefined => (TRUST_WORDS as readonly string[]).includes(v ?? '') ? (v as TrustWord) : undefined;
/**
 * A metadata key (SMD-5527): trimmed, as a typed filter is, and empty is unset; otherwise sent as given, a NUL
 * included, so the core's rule decides it. A key it refuses is its refusal on the page, never the list of a key
 * the GUI made of it (one cut at 64, or with a character dropped). Cut only at TEXT_MAX, which the core refuses as well.
 */
const metadataKey = (v: string | null) => {
	const t = v?.trim();
	return t ? t.slice(0, TEXT_MAX) : undefined;
};
/**
 * A cursor's characters (base64url), at most the core's 512: anything else is no cursor, left for the first page
 * rather than sent. One rule for the lists whose cursor has that shape, this one and the settled parts page (the
 * change feed's cursor is an audit row's id, read by params.ts's changeCursorIn, which trims it as cursorIn trims
 * these: SMD-4836). The module's own, not exported (review pass 6): a list that read its cursor by the shape alone
 * would read it untrimmed, which is what cursorIn mended.
 */
const cursorShaped = (v: string) => /^[A-Za-z0-9_-]{1,512}$/.test(v);
/**
 * A cursor as an address gives it: trimmed, as the core's reader trims one (list-cursor.ts), then asked for a
 * cursor's shape; undefined where it has none. One reader for both lists (review pass 5 of SMD-4446 PR 3d-1: the
 * settled parts page trimmed since its fourth pass and this one did not, under the comment above that calls the rule
 * one. White space at a cursor's edge, as a pasted or templated link carries it, opened page one here with the
 * damaged address kept, where the core reads the same text to its page; and an entry of the trail so damaged was
 * dropped, so Previous skipped a page).
 */
export const cursorIn = (v: string | null | undefined): string | undefined => {
	const t = (v ?? '').trim();
	return cursorShaped(t) ? t : undefined;
};

/**
 * The view's state from the address. Nothing unreadable reaches the core: a
 * filter it cannot hold is dropped, a page size past 1–PAGE_MAX is the default,
 * and a cursor of the wrong characters starts the list again. A cursor of the
 * right characters the core does not read (made under the other sort, or
 * altered) is the core's to refuse, which the page says in words; so is a
 * metadata key outside the core's rule (SMD-5527).
 */
export function readBrowse(params: URLSearchParams): BrowseQuery {
	const days = Number(params.get('days'));
	const limit = Number(params.get('limit'));
	const after = cursorIn(params.get('after'));
	const given = (params.get('back') ?? '').split('.').map(cursorIn).filter((c): c is string => c !== undefined);
	const trail = given.slice(-TRAIL_MAX);
	return {
		type: text(params.get('type')),
		topic: text(params.get('topic')),
		person: text(params.get('person')),
		actor: text(params.get('actor'), ACTOR_MAX),
		said_by: trust(params.get('said_by')),
		min_trust: trust(params.get('min_trust')),
		// The core takes up to 365,000 days; a whole number of them here.
		days: Number.isInteger(days) && days >= 1 && days <= 365_000 ? days : undefined,
		has_metadata: metadataKey(params.get('has_metadata')),
		sort: params.get('sort') === 'oldest' ? 'oldest' : 'newest',
		limit: Number.isInteger(limit) && limit >= 1 && limit <= PAGE_MAX ? limit : DEFAULT_PAGE_SIZE,
		after,
		// A trail with no page after it is no trail: the first page has nothing before it.
		trail: after ? trail : [],
		// Cut where the address says so, or where it holds more cursors than are kept (a hand-made one: review pass 2).
		cut: after !== undefined && (params.get('cut') === '1' || given.length > TRAIL_MAX),
	};
}

/** The list_thoughts input for this page: the filters, sort, size and cursor, nothing else. */
export function listInput(q: BrowseQuery) {
	return {
		limit: q.limit,
		sort: q.sort,
		...(q.after ? { after: q.after } : {}),
		...Object.fromEntries(FILTER_KEYS.filter((k) => q[k] !== undefined).map((k) => [k, q[k]])),
	};
}

/** The address of a page of this view: these filters (unless `bare`), sort and size, from `after` with `trail` behind it. */
function address(path: string, q: BrowseQuery, after: string | undefined, trail: string[], cut = false, bare = false): string {
	const p = new URLSearchParams();
	if (!bare) for (const k of FILTER_KEYS) if (q[k] !== undefined) p.set(k, String(q[k]));
	if (q.sort !== 'newest') p.set('sort', q.sort);
	if (q.limit !== DEFAULT_PAGE_SIZE) p.set('limit', String(q.limit));
	if (after) {
		p.set('after', after);
		if (trail.length) p.set('back', trail.slice(-TRAIL_MAX).join('.'));
		if (cut || trail.length > TRAIL_MAX) p.set('cut', '1');
	}
	const s = p.toString();
	return s ? `${path}?${s}` : path;
}

/**
 * The first page's address for these filters, sort and size: no cursor and no trail. What First page opens, and the
 * way back the error page offers from a cursor the core refused (SMD-4650: that link was the bare path, so a filtered
 * list came back unfiltered at the default size).
 */
export const browseFirstOf = (path: string, q: BrowseQuery): string => address(path, q, undefined, []);

/**
 * The links around a page: the next (from the core's cursor, with this page's
 * own cursor pushed onto the trail), the previous (the trail's last, or the
 * first page), the first page — each keeping the filters — and the first page
 * with no filter, keeping the order and size. Null where there is none: no next
 * at the end, no previous or first on the first page, and no previous where a
 * cut trail is spent (the page before is lost: First page is the way back).
 */
export function pageLinks(path: string, q: BrowseQuery, next: string | null) {
	const onFirst = q.after === undefined;
	const behind = q.trail.length ? q.trail[q.trail.length - 1] : undefined;
	return {
		next: next ? address(path, q, next, onFirst ? [] : [...q.trail, q.after!], q.cut) : null,
		previous: onFirst || (q.cut && behind === undefined) ? null : address(path, q, behind, q.trail.slice(0, -1), q.cut),
		first: onFirst ? null : browseFirstOf(path, q),
		clear: address(path, q, undefined, [], false, true),
	};
}
