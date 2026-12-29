import type { PageServerLoad } from './$types';
import { base } from '$app/paths';
import { firstLine, shortWord, windowWords } from '$lib/format';
import { OFFSET_MAX, readSearch, searchAddress, type ListedHit } from '$lib/search';
import { read } from '$lib/server/rest';
import type { KeywordResult, SearchThoughtsResult } from '$lib/types';
import { movedWords, typesOf } from '../../../../server-portable/stated-status.ts';

/** What a hit of either mode lists alike: its id, first line, time and trust, and whether it is superseded, ended or not yet begun. */
const listed = (h: Pick<SearchThoughtsResult['hits'][number], 'id' | 'content' | 'created_at' | 'supersededBy' | 'window' | 'metadata'>) => ({
	id: h.id,
	line: firstLine(h.content),
	created_at: h.created_at,
	// A string, not merely no null: a core from before SMD-5664 sends no such field for an exact-text hit, which read as
	// superseded on every hit (review pass 1).
	superseded: typeof h.supersededBy === 'string',
	valid: windowWords(h.window),
	trust: shortWord(h.metadata.trust),
});

// Search (SMD-2280 PR 2a): by meaning through search_thoughts — a fixed top N,
// identifier-shaped words and quoted spans matched exactly among them — or by
// exact text through search_thoughts_keyword, a page at a time. The query and
// mode are the address; both reads are POSTs, so the query reaches the core in
// a body. With no query nothing is read: a search is a logged act (query_log,
// when the operator has it on), the visitor's own.
export const load: PageServerLoad = async (event) => {
	const s = readSearch(event.url.searchParams);
	const form = { query: s.query, mode: s.mode, limit: s.limit };
	if (s.query === '') return { form, hits: null, vectorless: null, total: null, offset: 0, links: null };

	const session = event.locals.session!;
	if (s.mode === 'meaning') {
		const r = (await read(event, session, 'search_thoughts', { query: s.query, limit: s.limit })) as SearchThoughtsResult;
		const hits: ListedHit[] = r.hits.map((h) => ({
			...listed(h),
			// As the tool says it (render.ts): the similarity when there is one, and beside it an exact match (review pass 1:
			// an exact hit's similarity was hidden).
			score: h.similarity === null ? null : Math.round(h.similarity * 100) / 100,
			exact: h.matchedNeedles.length > 0,
			moved: h.moved && h.moved.length ? movedWords(typesOf(h.moved), h.movedNotRead) : null,
			occurrences: null,
		}));
		// The provider did not answer: the hits are the query's exact matches alone, which the page says (SMD-2891).
		return { form, hits, vectorless: r.vectorFailed?.matched ?? null, total: null, offset: 0, links: null };
	}
	const r = (await read(event, session, 'search_thoughts_keyword', { query: s.query, limit: s.limit, offset: s.offset })) as KeywordResult;
	const hits: ListedHit[] = r.hits.map((h) => ({
		...listed(h),
		score: null,
		exact: false,
		moved: null,
		occurrences: h.occurrences,
	}));
	// `total` is the whole match set; null past its end (an offset beyond it), where a full page is the only sign of more.
	const more = r.total !== null ? s.offset + hits.length < r.total : hits.length === s.limit;
	const path = `${base}/search`;
	return {
		form,
		hits,
		vectorless: null,
		total: r.total,
		offset: s.offset,
		links: {
			previous: s.offset > 0 ? searchAddress(path, s, Math.max(s.offset - s.limit, 0)) : null,
			next: more && s.offset + s.limit <= OFFSET_MAX ? searchAddress(path, s, s.offset + s.limit) : null,
		},
	};
};
