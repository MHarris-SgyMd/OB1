import { createHash } from 'node:crypto';
import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { base } from '$app/paths';
import { approvalDone, approvalRefusal, approvalRefused, approvalsInput, approvalsPage, approveFlash, approveFormOf, readApprovals, ticketHref, withdrawFlash, withdrawFormOf } from '$lib/approvals';
import { codeOf, may, read, write } from '$lib/server/rest';
import { cookieOptions } from '$lib/server/session';
import { approvalsCookie, FLASH_MAX_AGE, flashAs, flashOf, notAnswered, notYours } from '$lib/server/writes';
import type { ApprovalsRead, ApproveTicketResult, WithdrawTicketApprovalResult } from '$lib/types';

// Ticket approvals (SMD-5658 PR 2b): the open approvals of every ticket, newest first, a page at a time by the core's
// cursor; or one ticket's, with the brain's copy of its text (ticket_approvals with include_text, PR 2a: REST alone),
// under the visitor's own credential. A session whose whoami names approve_ticket approves the ticket here, the hashes
// of the text this page showed pinned; one naming withdraw_ticket_approval withdraws. Then the ticket's page again, by
// a redirect, saying from a flash cookie what was done, as the settled parts page does: a reload asks the page, not
// the decision again.
//
// The pins are computed here, from the copy's text as the core answered it, and carried in the form: never from what a
// browser posts of a text (it rewrites a field's line breaks), and never read again at submit, so the approval is of
// the text the page showed, or refused (APPROVAL_TEXT_DIFFERS) where board-sync copied another meanwhile.
//
// What the address means, what is asked, what the page is given, what a form posts and what each outcome says are
// $lib/approvals's, a pure module test-approvals-page.ts holds by value.

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

export const load: PageServerLoad = async (event) => {
	const session = event.locals.session!;
	const flash = approvalsCookie(event.locals.sessionCookie);
	const said = event.cookies.get(flash);
	const q = readApprovals(event.url.searchParams);
	const v = q.bad ? null : ((await read(event, session, 'ticket_approvals', approvalsInput(q) as never)) as ApprovalsRead);
	// Cleared once the read has answered, and said only to the session that made the decision, as the parts' flash is.
	if (said !== undefined) event.cookies.delete(flash, cookieOptions(event.url, event.locals.breakglass));
	const mine = said ? flashOf(session.id, said) : null;
	// The hashes of the text as received, 174's rule: the title as UTF-8, a null description as the empty string.
	const copy = v && v.ticket !== null && !('problem' in v.copy) ? v.copy : null;
	const pins = copy && copy.title !== undefined ? { titleSha256: sha256(copy.title), descriptionSha256: sha256(copy.description ?? '') } : null;
	if (copy && pins && (pins.titleSha256 !== copy.titleSha256 || pins.descriptionSha256 !== copy.descriptionSha256)) console.error('[dashboard] ticket_approvals: the copy’s text does not hash to its hashes');
	return approvalsPage(v, q, `${base}/approvals`, { canApprove: may(session, 'approve_ticket'), canWithdraw: may(session, 'withdraw_ticket_approval'), done: mine ? approvalDone(mine) : null }, pins);
};

/** The page again at the ticket's own address, saying what was done. */
function landed(event: RequestEvent, value: string, ticket: string): never {
	const session = event.locals.session!;
	event.cookies.set(approvalsCookie(event.locals.sessionCookie), flashAs(session.id, value), { ...cookieOptions(event.url, event.locals.breakglass), maxAge: FLASH_MAX_AGE });
	redirect(303, ticketHref(`${base}/approvals`, ticket));
}

/** A refusal's words: the page's for the code where it has them, a write not answered's, the session's, or the status's. */
function refusalOf(answer: { status: number; body: unknown }, verb: 'approve' | 'withdraw', ticket: string): { error: string } {
	const code = codeOf(answer.body);
	if (answer.status >= 500) console.error(`[dashboard] ${verb === 'approve' ? 'approve_ticket' : 'withdraw_ticket_approval'}: ${answer.status} ${code ?? ''}`.trimEnd());
	const facts = (answer.body ?? {}) as Record<string, unknown>;
	const error = notAnswered(code, verb) ?? approvalRefusal(code, facts, ticket)
		?? (code === 'WRITE_SCOPE_REQUIRED' || code === 'FORBIDDEN' || answer.status === 403 ? notYours(verb)
		: answer.status >= 500 ? `The brain could not ${verb === 'approve' ? 'approve the ticket' : 'withdraw its approvals'}${code ? ` (${code})` : ''}.`
		: `The brain refused the ${verb}${code ? ` (${code})` : ''}.`);
	return { error };
}

export const actions: Actions = {
	approve: async (event) => {
		const session = event.locals.session!;
		if (!may(session, 'approve_ticket')) return fail(403, approvalRefused({ error: notYours('approve') }));
		const form = await event.request.formData();
		const asked = approveFormOf((name) => String(form.get(name) ?? ''), new Date());
		if (!asked.ok) return fail(400, approvalRefused({ ticket: asked.ticket, ...asked.typed, error: asked.error }));
		const answer = await write(event, session, 'approve_ticket', asked.input);
		if (answer.ok) landed(event, approveFlash((answer.body as ApproveTicketResult).outcome, asked.input.ticket), asked.input.ticket);
		// After a refusal the load runs again, so a copy board-sync replaced meanwhile is the one the page shows.
		return fail(answer.status, approvalRefused({ ticket: asked.input.ticket, ...asked.typed, error: refusalOf(answer, 'approve', asked.input.ticket).error }));
	},
	withdraw: async (event) => {
		const session = event.locals.session!;
		if (!may(session, 'withdraw_ticket_approval')) return fail(403, approvalRefused({ error: notYours('withdraw') }));
		const form = await event.request.formData();
		const asked = withdrawFormOf((name) => String(form.get(name) ?? ''));
		if (!asked.ok) return fail(400, approvalRefused({ ticket: asked.ticket, error: asked.error }));
		const answer = await write(event, session, 'withdraw_ticket_approval', { ticket: asked.ticket });
		if (answer.ok) landed(event, withdrawFlash(answer.body as WithdrawTicketApprovalResult, asked.ticket), asked.ticket);
		return fail(answer.status, approvalRefused({ ticket: asked.ticket, error: refusalOf(answer, 'withdraw', asked.ticket).error }));
	},
};
