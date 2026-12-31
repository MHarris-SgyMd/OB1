// The way back from a refusal (SMD-2280 PR 2a and 2b; the settled parts, SMD-4446 PR 3d-1): a view the core refused a
// place in, opened again from its start. The error page prints the link, and this module chooses it, so a suite holds
// each view's link by value (review pass 4: the choice stood in the error page's script, and the one reader of it was
// the smoke, which holds one address of the four and the presence of two more).
//
// Pure: no session and no environment. `base` is the GUI's own (`$app/paths`), given by the caller.

import { METADATA_KEY } from '../../../server-portable/core/filter.ts';
import { browseFirstOf, readBrowse, type BrowseQuery } from './browse';
import { newestOf, readChanges } from './change-feed';
import { firstPageOf, readParts } from './parts';
import { readQueryLog, recentOf } from './query-log';

/**
 * Browse's address with its metadata key where the core's rule takes it, and without one it refuses: the rule the
 * core's schema holds `has_metadata` to, imported, not copied (SMD-5527 review pass 1). Not applied to what browse
 * sends, which the core decides.
 */
const takenKey = (q: BrowseQuery): BrowseQuery => (q.has_metadata === undefined || METADATA_KEY.test(q.has_metadata) ? q : { ...q, has_metadata: undefined });

/**
 * The views a refusal can be walked back from, by their path under the GUI's base: the link's words, and the address
 * it opens, made from the refused address by the view's own reader. A refused start or cursor is a 400, and the link
 * answers it alone. A 403 is the core's refusal of the key's scope, answered before the input is read, so the same
 * list from its start answers the same 403: no view offers its start for one (review pass 4 for the settled parts;
 * SMD-4650 for the three older views, which offered it).
 */
const RESTARTS: Record<string, { label: string; from: (params: URLSearchParams, path: string) => string }> = {
	// Browse with its filters, sort and size, without the cursor and its trail, and without a metadata key the core
	// refuses: it is sent as given, so the way back keeping it would answer the same refusal (SMD-5527).
	'/thoughts': { label: 'Browse from the first page', from: (params, path) => browseFirstOf(path, takenKey(readBrowse(params))) },
	// The change feed with its filters and size, without the start and the cursor.
	'/changes': { label: 'The newest changes', from: (params, path) => newestOf(path, readChanges(params)) },
	// The query log at its size, without the start.
	'/query-log': { label: 'The most recent searches', from: (params, path) => recentOf(path, readQueryLog(params)) },
	// The settled parts with their status and size, without the cursor.
	'/parts': { label: 'The settled parts from their first page', from: (params, path) => firstPageOf(readParts(params), path) },
};

/**
 * The way back for a refusal at `pathname`, or null: none for a status other than a 400 (a scope's refusal or a
 * fault) and for any other page. Each keeps the list's filters, as that view's own first page does, and drops the
 * part that was refused (review pass 2 of SMD-4446 PR 3d-1 for the settled parts: the bare path opened the pending
 * list at 25 whatever list was refused; SMD-4650 for the three older views, whose link was their bare path).
 */
export function restartOf(base: string, pathname: string, status: number, params: URLSearchParams): { href: string; label: string } | null {
	if (status !== 400 || !pathname.startsWith(`${base}/`)) return null;
	const view = pathname.slice(base.length);
	if (!Object.hasOwn(RESTARTS, view)) return null;
	return { href: RESTARTS[view].from(params, pathname), label: RESTARTS[view].label };
}
