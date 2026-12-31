import type { PageServerLoad } from './$types';
import { base } from '$app/paths';
import { listInput, pageLinks, readBrowse } from '$lib/browse';
import { firstLine, shortWord, windowWords } from '$lib/format';
import { read } from '$lib/server/rest';
import { cookieOptions } from '$lib/server/session';
import { deletedCookie, flashOf, THOUGHT_ID } from '$lib/server/writes';
import type { ListThoughtsResult } from '$lib/types';

// Browse (SMD-2280 PR 2a): every thought a page at a time, through the core's
// list_thoughts keyset (SMD-2995) — newest or oldest first, by its filters —
// the address holding the page's place, so Next, Previous and the browser's
// Back are links. One read a page; a cursor the core refuses is its 400, in
// words (rest.ts).
export const load: PageServerLoad = async (event) => {
	const q = readBrowse(event.url.searchParams);
	const session = event.locals.session!;
	// What the delete page just deleted (SMD-3322), said once: the flash cookie is cleared as it is read. Said only to
	// the session that deleted it (SMD-5420): one another session set — its list never reached, its key revoked or
	// signed out — or one with no tag is cleared and not said, so no key is told of a delete it did not make.
	const flash = deletedCookie(event.locals.sessionCookie);
	const said = event.cookies.get(flash) ?? '';
	if (said) event.cookies.delete(flash, cookieOptions(event.url, event.locals.breakglass));
	const deleted = said ? (flashOf(session.id, said) ?? '') : '';
	const page = (await read(event, session, 'list_thoughts', listInput(q))) as ListThoughtsResult;
	return {
		q,
		// Each thought as the list shows it, and no more: its text rides in the page (the overview's lesson, review pass 4).
		thoughts: page.thoughts.map((t) => ({
			id: t.id,
			line: firstLine(t.content),
			created_at: t.created_at,
			superseded: t.supersededBy !== null,
			valid: windowWords(t.window),
			type: shortWord(t.metadata.type),
			trust: shortWord(t.metadata.trust),
		})),
		links: pageLinks(`${base}/thoughts`, q, page.cursor),
		deleted: THOUGHT_ID.test(deleted) ? deleted.toLowerCase() : null,
	};
};
