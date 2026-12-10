// The way back from a refusal (SMD-2280 PR 2a and 2b; the settled parts, SMD-4446 PR 3d-1): a view the core refused a
// place in, opened again from its start. The error page prints the link, and this module chooses it, so a suite holds
// each view's link by value (review pass 4: the choice stood in the error page's script, and the one reader of it was
// the smoke, which holds one address of the four and the presence of two more).
//
// Pure: no session and no environment. `base` is the GUI's own (`$app/paths`), given by the caller.

import { firstPageOf, readParts } from './parts';

/**
 * The views a refusal can be walked back from, by their path under the GUI's base: the link's words, and the
 * refusals it answers. A refused start or cursor is a 400. A 403 is the core's refusal of the key's scope: the three
 * older views offer their start for it too, as they did, and the settled parts do not, since the same list from its
 * first page answers the same 403 (review pass 4).
 */
const RESTARTS: Record<string, { label: string; statuses: readonly number[] }> = {
	'/thoughts': { label: 'Browse from the first page', statuses: [400, 403] },
	'/changes': { label: 'The newest changes', statuses: [400, 403] },
	'/query-log': { label: 'The most recent searches', statuses: [400, 403] },
	'/parts': { label: 'The settled parts from their first page', statuses: [400] },
};

/**
 * The way back for a refusal at `pathname`, or null: none for a fault, for a status the view does not answer, and
 * for any other page. The settled parts' keeps the list's status and size, as that page's own First page does (review
 * pass 2: the bare path opened the pending list at 25 whatever list was refused); the older views' is their bare path.
 */
export function restartOf(base: string, pathname: string, status: number, params: URLSearchParams): { href: string; label: string } | null {
	if (!pathname.startsWith(`${base}/`)) return null;
	const view = pathname.slice(base.length);
	if (!Object.hasOwn(RESTARTS, view) || !RESTARTS[view].statuses.includes(status)) return null;
	return { href: view === '/parts' ? firstPageOf(readParts(params), pathname) : pathname, label: RESTARTS[view].label };
}
