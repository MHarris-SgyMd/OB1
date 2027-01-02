import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { base } from '$app/paths';
import { cursorIn } from '$lib/browse';
import { firstLine, oneLine } from '$lib/format';
import { addressOf, wholeIn, wordIn, wordOf } from '$lib/params';
import { decidedBy, verdictSaid } from '$lib/parts';
import { codeOf, may, readOrRefused, write } from '$lib/server/rest';
import { cookieOptions } from '$lib/server/session';
import { FLASH_MAX_AGE, flashAs, flashOf, notAnswered, notYours, proposalsCookie, THOUGHT_ID } from '$lib/server/writes';
import type { ProposalsResult } from '$lib/types';
import { SAID_BY, TRUST } from '../../../../server-portable/core/filter.ts';

const STATUSES = ['pending', 'accepted', 'rejected', 'stale', 'all'] as const;
/** Lineage, as the core's three-way `lineage`: every pair, only lineage pairs, or none of them. */
const LINEAGE = ['any', 'only', 'none'] as const;
/** The page's filters' defaults, which its address leaves out. */
const DEFAULTS = { status: 'pending', lineage: 'any', limit: 25 } as const;

/**
 * The page's filters and place, read from its address — a decision's too: its form posts to `?/<action>&<filters>`,
 * so the load that runs after a refused decision lists the rows the visitor was deciding among, the refused one with
 * its words beside it (a form posting to `?/<action>` alone came back to the pending list, without the row), and the
 * redirect after a decision lands on them, on the page they were on.
 */
const filtersOf = (params: URLSearchParams) => ({
	status: wordIn(params, 'status', STATUSES, DEFAULTS.status),
	lineage: wordIn(params, 'lineage', LINEAGE, DEFAULTS.lineage),
	limit: wholeIn(params, 'limit', 1, 200, DEFAULTS.limit),
	// SMD-3303: the cursor the page before ended with, carried by Next alone; the filters' form sends none, so a new
	// filter starts at the first page, as browse's does. Trimmed and asked for a cursor's shape by the reader the other
	// lists use (browse.ts's cursorIn): one of another shape starts the list again, and one of the right shape made under
	// other filters, or altered, is the core's to refuse (REFUSED_CURSOR), which the page says above the list.
	after: cursorIn(params.get('after')),
});
type Filters = ReturnType<typeof filtersOf>;

/** What the page asks of list_supersession_proposals: its filters, its size and its place. */
const inputOf = (q: Filters) => ({
	status: q.status,
	limit: q.limit,
	...(q.lineage === 'any' ? {} : { lineage: q.lineage === 'only' }),
	...(q.after ? { after: q.after } : {}),
});

/** The address of this list's page from `after` (its first page with none): the filters kept, the defaults left out. */
const pageOf = (q: Filters, after: string | undefined) => addressOf(`${base}/proposals`, { ...q, after }, DEFAULTS);

/** The lineage filter in the form's words. */
const LINEAGE_SAID: Record<(typeof LINEAGE)[number], string> = { any: 'with the rest', only: 'only', none: 'left out' };

/**
 * A cursor the core refused, in the page's words (SMD-3303): one made under other filters — a link whose status or
 * lineage was edited with its cursor kept — names the filters it was made under, as the refusal's `made` gives them
 * (its words kept only where they are the form's), and any other is one the brain does not read. Either way, the
 * first page of the filters the address asks for is the way on.
 */
function cursorRefusal(facts: Record<string, unknown>, q: Filters): string {
	const asked = `Status “${q.status}”, lineage pairs ${LINEAGE_SAID[q.lineage]}`;
	if (facts.reason === 'filters') {
		const made = (typeof facts.made === 'object' && facts.made !== null ? facts.made : {}) as Record<string, unknown>;
		const status = wordOf(STATUSES, typeof made.status === 'string' ? made.status : null);
		const lineage = made.lineage === true ? 'only' : made.lineage === false ? 'none' : made.lineage === null ? 'any' : null;
		const under = status && lineage ? ` (Status “${status}”, lineage pairs ${LINEAGE_SAID[lineage]}${typeof made.judgeKey === 'string' ? ', one pass’s proposals alone' : ''})` : '';
		return `That page link’s place was made in another list${under} than the one this page asks for (${asked}), so it is no place in this one. Start this list from its first page.`;
	}
	return `That page link’s place is not one the brain reads: it was altered, or cut short. Start this list (${asked}) from its first page.`;
}

// Supersession proposals (SMD-2280 PR 2b): the pairs the consolidation pass
// judged one to outdate or duplicate the other, most confident first, with its
// verdict, its reason and both thoughts as they are now. A session whose
// whoami names review_supersession_proposal (SMD-3338) decides one here
// (SMD-3322 PR 4): accept, or reject — the core's one decision, with the CLI's
// writer and lineage guards, under the visitor's credential. Then the page
// again, by a redirect, saying from a flash cookie what the decision did, as
// the workers page does: a reload asks the page, not the decision again. The
// page reads `limit` rows at a time and Next follows the core's cursor (`after`,
// SMD-3249; SMD-3303), the address holding the filters and the place, as
// browse's does; a cursor the core refuses is said above the list with the
// first page's link, not as the error page.

/**
 * What the flash cookie says, read back into the page's words; null for anything else.
 * `accept.<id>.<written 1|0>.<lapsed>` or `reject.<id>.<plain|cleared|held|moved|again>`.
 */
function doneFrom(value: string): string | null {
	const [op, id, a, b] = value.split('.');
	if (!THOUGHT_ID.test(id ?? '')) return null;
	if (op === 'accept') {
		const lapsed = Number(b);
		if ((a !== '1' && a !== '0') || !Number.isInteger(lapsed) || lapsed < 0) return null;
		const them = lapsed === 1 ? 'a capture-only pointer' : `${lapsed.toLocaleString('en-US')} capture-only pointers`;
		return `Accepted proposal ${id}: the side it names now supersedes the other${a === '1' ? '' : ' (the pointer was already there, and a reject will leave it)'}.` +
			(lapsed ? ` It also cleared ${them} onto the side that stands, which a reject does not restore.` : '');
	}
	if (op === 'reject') {
		const said: Record<string, string> = {
			plain: `Rejected proposal ${id}.`,
			// The reject's answer does not say whether the accept had cleared any capture-only pointer: said as an if (review pass 1).
			cleared: `Rejected proposal ${id}, which was accepted: the pointer its accept wrote is cleared. A capture-only pointer that accept may have cleared stays cleared.`,
			held: `Rejected proposal ${id}, which was accepted: its pointer was there before the accept, so it stays.`,
			moved: `Rejected proposal ${id}, which was accepted: its pointer was changed since, so there was nothing of the accept’s to clear.`,
			again: `Rejected proposal ${id} again: this decision, its note and its reviewer replace the earlier reject’s.`,
		};
		return said[a ?? ''] ?? null;
	}
	return null;
}

export const load: PageServerLoad = async (event) => {
	const session = event.locals.session!;
	const flash = proposalsCookie(event.locals.sessionCookie);
	const said = event.cookies.get(flash);
	const q = filtersOf(event.url.searchParams);
	const asked = await readOrRefused(event, session, 'list_supersession_proposals', inputOf(q), ['REFUSED_CURSOR']);
	// Cleared once the list has answered, on the page that says it (SMD-5414, as the settled parts page's is since its
	// review pass 1): it was cleared before the read, and a load that threw still sent the deletion, so the page a
	// reload brought listed the rows with no word of the decision or of the pointers an accept cleared. Kept past a
	// failed load, it is said by the next page within its minute.
	if (said !== undefined) event.cookies.delete(flash, cookieOptions(event.url, event.locals.breakglass));
	// Said only to the session that decided (SMD-5420): one another session set, or one with no tag, is cleared and not said.
	const mine = said ? flashOf(session.id, said) : null;
	// A refused cursor lists nothing: the page says why, with the first page's link (SMD-3303).
	const v: Pick<ProposalsResult, 'proposals' | 'cursor' | 'remaining' | 'reviewersRead'> = asked.ok ? (asked.body as ProposalsResult) : { proposals: [], cursor: null, remaining: 0, reviewersRead: true };
	// Each side as the page shows it: its first line, its writer's marks (any write key writes them), what supersedes it.
	const side = (s: ProposalsResult['proposals'][number]['newer']) => ({
		id: s.id,
		line: firstLine(s.content),
		created_at: s.created_at,
		edited: s.edited,
		writer: s.writer && { name: s.writer.name === null ? null : oneLine(s.writer.name, 80), kind: wordOf(SAID_BY, s.writer.kind), trust: wordOf(TRUST, s.writer.trust), captureOnly: s.writer.captureOnly },
		supersededBy: s.supersededBy,
	});
	return {
		// The filters alone, for the form: the cursor rides `filters`, `next` and `first`, not the form, so a new filter starts again.
		q: { status: q.status, lineage: q.lineage, limit: q.limit },
		// The filters and the place as the address carries them, defaults left out: a decision's action takes them after
		// `?/<action>`, so the page after it, a refusal's or the redirect's, is this page of this list.
		filters: addressOf('', q, DEFAULTS).slice(1),
		// SMD-3303: the next page's address while more follow (these filters and the cursor this page ended with), how
		// many follow, and the first page's from a page that followed a cursor; and a cursor the core refused, in words.
		next: v.cursor ? pageOf(q, v.cursor) : null,
		remaining: v.remaining,
		first: q.after ? pageOf(q, undefined) : null,
		cursorRefused: asked.ok ? null : cursorRefusal(asked.facts, q),
		canReview: may(session, 'review_supersession_proposal'),
		done: mine ? doneFrom(mine) : null,
		// SMD-3338: false when a decided row was listed on a brain short of 114, which records no reviewer; absent from a core before it.
		reviewersRead: v.reviewersRead !== false,
		proposals: v.proposals.map((p) => ({
			id: p.id,
			status: p.status,
			// The verdict in the tool's words (render.ts's renderSupersessionProposals), asked as the table's own key alone,
			// and one the page does not know said so (SMD-4649: any member of the table answered, `constructor` a function).
			verdict: verdictSaid(p.verdict),
			// An accept of an undirected verdict names the side that stands: a button for each.
			undirected: p.verdict === 'conflict_undirected',
			confidence: p.confidence,
			// The judge reads both thoughts' text, which can steer it: its reason and the review note are one line each.
			reason: p.reason === null ? null : oneLine(p.reason, 300),
			judgeKey: oneLine(p.judgeKey, 120),
			judgedAt: p.judgedAt,
			reviewedAt: p.reviewedAt,
			reviewNote: p.reviewNote === null ? null : oneLine(p.reviewNote, 300),
			// SMD-3338: who decided an accepted or rejected row, said as the Settled parts page says it (SMD-4649): the key's
			// name on one line and cut, and a kind, then or now, only where it is one of the registry's words, any other
			// said to be unknown to the page (it read "kind not classified").
			decidedBy: decidedBy(p.reviewer, 'proposal'),
			// While accepted: the side whose supersedes column the acceptance wrote.
			stands: p.status === 'accepted' && p.supersedingId ? (p.supersedingId === p.newer.id ? 'newer' : p.supersedingId === p.older.id ? 'older' : null) : null,
			lineage: p.lineage,
			newer: side(p.newer),
			older: side(p.older),
		})),
	};
};

/** The refusals `force` waives on an accept (SMD-3338): the page offers "Accept anyway" after one. */
const FORCEABLE = new Set(['REFUSED_EDITED_SINCE', 'REFUSED_LINEAGE_PAIR', 'REFUSED_WRITER']);

/** A refusal of the core's in the page's words, by its code and the facts beside it (the tool's, in render.ts, said for a page). */
function refusedWords(code: string | undefined, facts: Record<string, unknown>, decision: 'accept' | 'reject'): string | undefined {
	const stays = facts.status === 'rejected' ? 'Left as it is, it stays rejected, the expected decision' : 'Rejecting it is the expected decision';
	switch (code) {
		case 'NOT_FOUND': return 'No such proposal: it may have gone with one of its thoughts. The list below is current.';
		case 'REFUSED_EDITED_SINCE': return 'A thought was edited since this pair was judged (as a stale proposal’s most often was), so the verdict is about a text that is gone. Read both; accept anyway if it still holds, or reject it.';
		// What its force also waives (review pass 2): a WRITER flag the row carries, as the CLI's refusal says.
		case 'REFUSED_LINEAGE_PAIR': return `One side derives from the other (a lineage pair): accepting writes the pointer while the derivation still names its input, which search then treats as superseded. ${stays}; accept anyway only if that is what you mean${Array.isArray(facts.flags) && facts.flags.length ? ' — it also accepts over the proposal’s WRITER flag (a capture-only or lower-trust side standing)' : ''}.`;
		case 'REFUSED_WRITER': {
			// What accepting anyway also does (review pass 1): the capture-only pointers onto the side that stands it clears,
			// a second write past force that a reject does not restore, and the edit force also accepts over.
			const side = (Array.isArray(facts.flags) ? (facts.flags[0] as { stands?: unknown } | undefined)?.stands : undefined) === 'older' ? 'older' : 'newer';
			const lapses = (facts.lapses as Record<string, unknown> | undefined)?.[side];
			const n = typeof lapses === 'number' && lapses > 0 ? lapses : 0;
			const clears = n ? ` Accepting anyway also clears ${n === 1 ? 'a capture-only pointer' : `${n.toLocaleString('en-US')} capture-only pointers`} onto that side, which a reject does not restore.` : '';
			return `The side that would stand is a capture-only key’s text, or of a lower trust than the other (the WRITER flag). Read both writers; accept anyway if it should stand${facts.edited === true ? ' (that also accepts over a text edited since judged)' : ''}${facts.status === 'rejected' ? '; left as it is, it stays rejected' : ', or reject it'}.${clears}`;
		}
		case 'REFUSED_DIRECTION_REQUIRED': return 'The judge did not say which thought is current: accept with the side that stands.';
		case 'REFUSED_ALREADY_ACCEPTED': return 'This proposal is already accepted. A reject first clears its pointer if it still holds this proposal’s value; then it can be accepted again.';
		case 'REFUSED_ALREADY_SUPERSEDES': return 'The side that would stand already supersedes a third thought, and a thought holds one predecessor: edit that thought’s pointer, or reject this proposal.';
		case 'REFUSED_PROPOSAL_WOULD_CYCLE': return facts.chainTooLong === true
			? 'The chain of supersedes pointers here is longer than the brain walks, so whether this pointer would close a loop cannot be told. Reject this proposal, or shorten the chain first.'
			: 'Writing this pointer would close a loop of supersedes pointers. Reject this proposal, or clear the other pointer first.';
		case 'REFUSED_SUPERSEDED_GONE': return 'The thought to be superseded no longer exists: reject this proposal.';
		case 'REFUSED_REVIEW_ARGUMENT': return facts.problem === 'note_marker'
			? 'A note may not begin with “settled by the pass:” — that marker is the consolidation pass’s own.'
			: `The brain refused the ${decision}’s arguments (${String(facts.problem ?? code)}).`;
		default: return undefined;
	}
}

/**
 * One decision on the proposal its form names, under the visitor's credential: an accept with the side that stands
 * (an undirected verdict's button names it) and force where the page offered "Accept anyway", or a reject; a note with
 * either. Done, the page again under the filters the form carried, its flash cookie saying what the decision did.
 */
/**
 * What a decision that did not land hands the page: the proposal it named (null for none), what it posted, whether
 * force would waive it, whether it may have been made all the same (the line at the top of the page says so, SMD-5414),
 * and its words — one shape, so the page reads each.
 */
type Refused = { id: string | null; direction: 'newer' | 'older' | null; note: string; forceable: boolean; gone: boolean; unsure: boolean; error: string };
const refused = (status: number, r: Partial<Refused> & { error: string }) => fail(status, { id: null, direction: null, note: '', forceable: false, gone: false, unsure: false, ...r } satisfies Refused);
const SIDES = ['newer', 'older'] as const;
type Side = (typeof SIDES)[number];

async function decide(event: RequestEvent, decision: 'accept' | 'reject') {
	const session = event.locals.session!;
	if (!may(session, 'review_supersession_proposal')) return refused(403, { error: notYours(decision) });
	const form = await event.request.formData();
	const field = (name: string) => String(form.get(name) ?? '');
	const back = filtersOf(event.url.searchParams);
	const id = field('id');
	if (!THOUGHT_ID.test(id)) return refused(400, { error: 'Name the proposal to decide: its form carries it.' });
	// "Accept anyway" beside a row is a button of the row's own form (SMD-5414), so it posts the note as the row's field
	// holds it: its `force` value is `1`, or, where the refused accept named the side that stands (an undirected
	// verdict's), that side, since a button carries one value and the row's accept buttons carry `direction`. The form
	// for a refusal with no row posts `force=1` and the side as `direction`. A post naming two sides is refused.
	const forced = field('force');
	const forcedSide = wordOf(SIDES, forced) as Side | null;
	const postedSide = wordOf(SIDES, field('direction')) as Side | null;
	const direction = decision === 'accept' ? (postedSide ?? forcedSide) : null;
	// As typed, NUL out (no Postgres text holds one); the core trims it and holds it to 2,000 characters.
	const note = field('note').replaceAll('\0', '').trim();
	if (decision === 'accept' && forcedSide && postedSide && forcedSide !== postedSide) return refused(400, { id, note, error: 'Name one side that stands: this accept named both.' });
	if (note.length > 2000) return refused(400, { id, direction, note, error: `A note is at most 2,000 characters; this one is ${note.length.toLocaleString('en-US')}.` });
	const force = decision === 'accept' && (forced === '1' || forcedSide !== null);
	const answer = await write(event, session, 'review_supersession_proposal', {
		id,
		decision,
		...(direction ? { direction } : {}),
		...(note ? { note } : {}),
		...(force ? { force: true } : {}),
	});
	if (answer.ok) {
		const v = answer.body as { written?: boolean | null; lapsed?: unknown[]; cleared?: boolean | null; previousStatus?: string; previousPointerWritten?: boolean | null };
		const facts = decision === 'accept'
			? `${v.written === false ? 0 : 1}.${Array.isArray(v.lapsed) ? v.lapsed.length : 0}`
			: v.previousStatus === 'accepted' ? (v.cleared ? 'cleared' : v.previousPointerWritten === false ? 'held' : 'moved') : v.previousStatus === 'rejected' ? 'again' : 'plain';
		event.cookies.set(proposalsCookie(event.locals.sessionCookie), flashAs(session.id, `${decision}.${id}.${facts}`), { ...cookieOptions(event.url, event.locals.breakglass), maxAge: FLASH_MAX_AGE });
		redirect(303, addressOf(`${base}/proposals`, back, DEFAULTS));
	}
	const code = codeOf(answer.body);
	const facts = (answer.body ?? {}) as Record<string, unknown>;
	if (answer.status >= 500) console.error(`[dashboard] review_supersession_proposal: ${answer.status} ${code ?? ''}`.trimEnd());
	return refused(answer.status, {
		id,
		direction,
		note,
		// The page offers "Accept anyway" after a refusal force waives, on an accept not already forced.
		forceable: decision === 'accept' && !force && FORCEABLE.has(code ?? ''),
		// No such proposal: no filter lists it, so the page says nothing of where to find it (review pass 2).
		gone: code === 'NOT_FOUND',
		// Whether it may have been made all the same, as the settled parts page tells it (part-decision.ts's partUnsure):
		// a timeout, a connection lost after sending, or a fault the brain answered, each a 5xx; of the 5xx, one never
		// sent (GUI_UNREACHABLE) was not made. The line at the top of the page says it (SMD-5414).
		unsure: answer.status >= 500 && code !== 'GUI_UNREACHABLE',
		error: notAnswered(code, decision) ?? refusedWords(code, facts, decision) ?? (answer.status === 403 ? notYours(decision) : answer.status >= 500 ? `The brain could not ${decision} the proposal${code ? ` (${code})` : ''}.` : `The brain refused the ${decision}${code ? ` (${code})` : ''}.`),
	});
}

export const actions: Actions = {
	accept: (event) => decide(event, 'accept'),
	reject: (event) => decide(event, 'reject'),
};
