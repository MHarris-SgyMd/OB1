import type { PageServerLoad } from './$types';
import { base } from '$app/paths';
import { addressOf, wholeIn, wordIn } from '$lib/params';
import { PART_STATUSES, PARTS_CURSOR, PARTS_DEFAULTS, partRow } from '$lib/parts';
import { read } from '$lib/server/rest';
import type { PartsResult } from '$lib/types';

// Settled parts (SMD-4446 PR 3d-1): the statements the consolidation pass found settled, one a row, oldest judged
// first, each with its two quotes shown in their thoughts' texts as the texts stand: list_settled_parts, under the
// visitor's own credential. A part has no confidence to order by, so the queue is read from its head, and Next follows
// the core's cursor (`after`, kept out of the form so a new filter starts again, as the change feed's is). The page
// lists; nothing decides a part through a surface yet, and the page offers no decision.
export const load: PageServerLoad = async (event) => {
	const params = event.url.searchParams;
	const after = params.get('after') ?? '';
	const q = {
		status: wordIn(params, 'status', PART_STATUSES, PARTS_DEFAULTS.status),
		limit: wholeIn(params, 'limit', 1, 200, PARTS_DEFAULTS.limit),
		// The cursor of the page before, carried by Next alone; one of another shape starts again.
		after: PARTS_CURSOR.test(after) ? after : undefined,
	};
	const v = (await read(event, event.locals.session!, 'list_settled_parts', {
		status: q.status,
		limit: q.limit,
		...(q.after ? { after: q.after } : {}),
	})) as PartsResult;
	const path = `${base}/parts`;
	return {
		q,
		// Each part as the page shows it, and no more ($lib/parts): its texts one line each.
		parts: v.parts.map(partRow),
		// The next page, while more follow: the same filters, and the cursor this page ended with.
		next: v.cursor ? addressOf(path, { status: q.status, limit: q.limit, after: v.cursor }, PARTS_DEFAULTS) : null,
		// The first page under the same filters, from a page that followed a cursor.
		first: q.after ? addressOf(path, { status: q.status, limit: q.limit }, PARTS_DEFAULTS) : null,
		remaining: v.remaining,
	};
};
