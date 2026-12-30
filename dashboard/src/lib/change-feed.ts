// The change feed's address (SMD-2280 PR 2b): its filters, its start and its place, read as the core takes them, and
// the addresses its links and the error page's way back open. Pure and shared by the page's server load and the
// error page's way back (restart.ts): nothing here reads the session or the environment. It stood in the page's
// server load until SMD-4650, whose way back reads it too.

import { addressOf, changeCursorIn, textIn, wholeIn } from './params';

/** The kinds of change thought_changes takes. */
export const CHANGE_ACTIONS = ['capture', 'update', 'delete', 'mentions'] as const;
export type ChangeAction = (typeof CHANGE_ACTIONS)[number];
/** The page size the address leaves out. */
export const CHANGES_DEFAULT_LIMIT = 50;

/**
 * The feed's state from its address. The address holds the filters, the start (`since`, a time the visitor typed)
 * and the place (`after`, the cursor Next carries, kept out of the form so a new filter starts again: review pass 1).
 */
export function readChanges(params: URLSearchParams) {
	return {
		// A time with its zone or a date; the core refuses another (REFUSED_SINCE, rest.ts's words).
		since: textIn(params, 'since', 100),
		// The cursor of the page before, carried by Next alone: trimmed as the core trims it (params.ts's changeCursorIn,
		// SMD-4836), and one of the wrong shape starts again.
		after: changeCursorIn(params.get('after')),
		others_only: params.get('others_only') === '1',
		// A key's name: the core's actor bound.
		agent: textIn(params, 'agent', 200),
		actions: [...new Set(params.getAll('action'))].filter((a): a is ChangeAction => (CHANGE_ACTIONS as readonly string[]).includes(a)),
		limit: wholeIn(params, 'limit', 1, 200, CHANGES_DEFAULT_LIMIT),
	};
}
export type ChangesQuery = ReturnType<typeof readChanges>;

/** The filters and size an address of the feed keeps, by their names in the address: neither the start nor the place. */
export const changesKept = (q: ChangesQuery) => ({ others_only: q.others_only, agent: q.agent, action: q.actions, limit: q.limit });

/**
 * The newest changes under these filters and this size: no start and no place. What the page's own link to the
 * newest opens, and the way back the error page offers from a start or a place the core refused (SMD-4650: that link
 * was the bare path, so a filtered feed came back unfiltered at the default size).
 */
export const newestOf = (path: string, q: ChangesQuery): string => addressOf(path, changesKept(q), { limit: CHANGES_DEFAULT_LIMIT });
