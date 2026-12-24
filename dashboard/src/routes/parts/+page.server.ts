import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { base } from '$app/paths';
import { addressOf } from '$lib/params';
import { partDecisionOf, partDone, partFlash, partForceable, partNow, partRefusal, partRefused, partReread, partUnsure, type PartDecision, type PartRefused } from '$lib/part-decision';
import { PARTS_DEFAULTS, partsInput, partsPage, readParts } from '$lib/parts';
import { codeOf, may, read, write } from '$lib/server/rest';
import { cookieOptions } from '$lib/server/session';
import { FLASH_MAX_AGE, flashAs, flashOf, notAnswered, notYours, partsCookie } from '$lib/server/writes';
import type { PartsResult } from '$lib/types';

// Settled parts (SMD-4446 PR 3d-1): the statements the consolidation pass found settled, one a row, oldest judged
// first, each with its two quotes shown in their thoughts' texts as the texts stand: list_settled_parts, under the
// visitor's own credential. A part has no confidence to order by, so the queue is read from its head, and Next follows
// the core's cursor (`after`, kept out of the form so a new filter starts again, as the change feed's is).
//
// A session whose whoami names review_settled_part decides a part here (PR 3d-2): accept, or reject, the core's one
// decision (PR 3b-2), under the visitor's credential, with the read the row's form carries. Then the page again, by a
// redirect, saying from a flash cookie what the decision did, as the proposals page does: a reload asks the page, not
// the decision again.
//
// The load is the call, the session's two facts and the flash. What the address means, what is asked and what the
// page is given are $lib/parts's, and what a form posts, what a decision says and what a refusal says are
// $lib/part-decision's: pure modules a suite holds by value (review pass 1 of PR 3d-1: a row had read this file's
// text instead).
export const load: PageServerLoad = async (event) => {
	const session = event.locals.session!;
	const flash = partsCookie(event.locals.sessionCookie);
	const said = event.cookies.get(flash);
	const q = readParts(event.url.searchParams);
	const v = (await read(event, session, 'list_settled_parts', partsInput(q))) as PartsResult;
	// Cleared once the list has answered, on the page that says it (PR 3d-2's review pass 1: it was cleared before
	// the read, so a list the core did not answer sent the error page with the cookie gone, and what the decision
	// did, and what force waived, was never said). Kept past a failed load, it is said by the next page within its
	// minute.
	if (said !== undefined) event.cookies.delete(flash, cookieOptions(event.url, event.locals.breakglass));
	// The flash is the session's that made the decision (PR 3d-2's review pass 2): kept past a load that failed, or
	// a session that ended there, it could be met by another key signed in on the same browser within its minute,
	// and told it of a decision that key did not make. Another session's is cleared and not said.
	const mine = said ? flashOf(session.id, said) : null;
	return partsPage(v, q, `${base}/parts`, { canReview: may(session, 'review_settled_part'), done: mine ? partDone(mine) : null });
};

const refused = (status: number, r: Partial<PartRefused> & { error: string }) => fail(status, partRefused(r));

/**
 * One decision on the part its form names, under the visitor's credential: an accept, with force where the page
 * offered "Accept anyway", or a reject; a note with either; and the read the form carries, which the core compares
 * with the part as it is. Done, the page again at the place the form's action carried, its flash cookie saying what
 * the decision did. Refused, the page at that place with the refusal's words, for the row or for the top.
 */
async function decide(event: RequestEvent, decision: PartDecision) {
	const session = event.locals.session!;
	const verb = decision === 'accept' ? 'acceptPart' : 'rejectPart';
	if (!may(session, 'review_settled_part')) return refused(403, { error: notYours(verb) });
	const form = await event.request.formData();
	const asked = partDecisionOf((name) => String(form.get(name) ?? ''), decision);
	const { id, was, wasAt, note } = asked.posted;
	if (!asked.ok) return refused(400, { id, decision, was, wasAt, note, error: asked.error });
	const answer = await write(event, session, 'review_settled_part', asked.input);
	if (answer.ok) {
		event.cookies.set(partsCookie(event.locals.sessionCookie), flashAs(session.id, partFlash(decision, asked.input.id, answer.body)), { ...cookieOptions(event.url, event.locals.breakglass), maxAge: FLASH_MAX_AGE });
		redirect(303, addressOf(`${base}/parts`, readParts(event.url.searchParams), PARTS_DEFAULTS));
	}
	const code = codeOf(answer.body);
	const facts = (answer.body ?? {}) as Record<string, unknown>;
	if (answer.status >= 500) console.error(`[dashboard] review_settled_part: ${answer.status} ${code ?? ''}`.trimEnd());
	return refused(answer.status, {
		id,
		// Which decision the note was typed for: the row's field takes it back only where the row still offers that one.
		decision,
		was,
		wasAt,
		note,
		// The page offers "Accept anyway" after a refusal force waives, on an accept not already forced.
		forceable: partForceable(code, decision, asked.posted.force),
		// No such part: no status lists it, so the page says nothing of where to find it.
		gone: code === 'NOT_FOUND',
		// What a part no longer as the form read it says of its row, the status it is in now, and whether the
		// decision may have been made though the brain did not confirm it: the page's to place (PR 3d-2's review
		// pass 2).
		reread: partReread(code, facts),
		now: partNow(code, facts),
		unsure: partUnsure(code, answer.status),
		error: notAnswered(code, verb) ?? partRefusal(code, facts, decision, was) ?? (answer.status === 403 ? notYours(verb) : answer.status >= 500 ? `The brain could not ${decision} the part${code ? ` (${code})` : ''}.` : `The brain refused the ${decision}${code ? ` (${code})` : ''}.`),
	});
}

export const actions: Actions = {
	accept: (event) => decide(event, 'accept'),
	reject: (event) => decide(event, 'reject'),
};
