import type { PageServerLoad } from './$types';
import { base } from '$app/paths';
import { partsInput, partsPage, readParts } from '$lib/parts';
import { read } from '$lib/server/rest';
import type { PartsResult } from '$lib/types';

// Settled parts (SMD-4446 PR 3d-1): the statements the consolidation pass found settled, one a row, oldest judged
// first, each with its two quotes shown in their thoughts' texts as the texts stand: list_settled_parts, under the
// visitor's own credential. A part has no confidence to order by, so the queue is read from its head, and Next follows
// the core's cursor (`after`, kept out of the form so a new filter starts again, as the change feed's is). The page
// lists and offers no decision: the review_settled_part tool decides a part, and the page's controls are a later cut.
//
// The load is the call alone. What the address means, what is asked and what the page is given are $lib/parts's, a
// pure module a suite holds by value (review pass 1: a row had read this file's text instead).
export const load: PageServerLoad = async (event) => {
	const q = readParts(event.url.searchParams);
	const v = (await read(event, event.locals.session!, 'list_settled_parts', partsInput(q))) as PartsResult;
	return partsPage(v, q, `${base}/parts`);
};
