// The query log's address (SMD-2280 PR 2b): its start and its size, read as the core takes them, and the address the
// error page's way back opens. Pure and shared by the page's server load and the error page's way back (restart.ts):
// nothing here reads the session or the environment. It stood in the page's server load until SMD-4650, whose way
// back reads it too.

import { addressOf, textIn, wholeIn } from './params';

/** The page size the address leaves out. */
export const QUERY_LOG_DEFAULT_LIMIT = 50;

/** The log's state from its address: the start (`since`) and how many searches a page holds. */
export function readQueryLog(params: URLSearchParams) {
	return {
		// A time with its zone or a date; the core refuses another (REFUSED_SINCE, rest.ts's words).
		since: textIn(params, 'since', 100),
		limit: wholeIn(params, 'limit', 1, 1000, QUERY_LOG_DEFAULT_LIMIT),
	};
}
export type QueryLogQuery = ReturnType<typeof readQueryLog>;

/**
 * The most recent searches at this size: no start. The way back the error page offers from a start the core refused
 * (SMD-4650: that link was the bare path, so a page of another size came back at the default).
 */
export const recentOf = (path: string, q: QueryLogQuery): string => addressOf(path, { limit: q.limit }, { limit: QUERY_LOG_DEFAULT_LIMIT });
