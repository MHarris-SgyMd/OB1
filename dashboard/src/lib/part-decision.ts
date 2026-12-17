// A settled part's decision on its page (SMD-4446 PR 3d-2): what a row offers, what its form posts and the page
// asks of the core for it, what a decision that landed says, and what a refusal says. The decision is the core's
// review_settled_part (PR 3b-2), made under the visitor's own credential: an accept or a reject, with the read the
// reviewer made. That read is what the page showed: the part's status and, for a decided part, the time of that
// decision, each carried by the row's own form. So a decision made on a row that has changed since is refused, and
// the page says so beside the row as it is now, or at its top where the list no longer holds the part.
//
// Pure, as $lib/parts is, and shared by the server's actions, the page and the suites: nothing here reads the
// session or the environment, and no sentence here prints a text another wrote. A refusal's words are made from its
// code and from words this module knows (a status, a side); a word off the wire that is none of them is said to be
// unknown to this page. The one word printed as the wire gave it is REFUSED_REVIEW_ARGUMENT's `problem`, and only
// where it is lower-case letters and underscores, 40 at most: otherwise the refusal's code is said.

import { PART_STATUSES } from './parts';

export type PartDecision = 'accept' | 'reject';
/** A part's own statuses: what a form's `was` carries (the filter's words less `all`). */
const WAS = PART_STATUSES.filter((s): s is Exclude<(typeof PART_STATUSES)[number], 'all'> => s !== 'all');
export type PartWas = (typeof WAS)[number];
const isWas = (v: string): v is PartWas => (WAS as readonly string[]).includes(v);
const isDecided = (was: string): boolean => was === 'accepted' || was === 'rejected';

/**
 * A part's id as the listing gives one: a uuid in lower case, as Postgres writes one. Review pass 3: capitals were
 * taken too, and the page knows a refusal's row by the id's exact text, so a hand-made post of a listed part's id in
 * capitals had its refusal said at the top as "not on this page", the row below it. The page's own forms post the
 * listing's id.
 */
const PART_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * A decision's time as a form carries it: the listing's `reviewedAt`, an ISO-8601 time with its zone. The core
 * compares it to the millisecond and reads any such time; the page's forms carry the one the listing gave.
 */
const DECIDED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
/** The longest note the core records with a decision (schemas.ts's REVIEW_NOTE). */
export const PART_NOTE_MAX = 2000;

/**
 * What a row offers a session that may decide, by the status the row shows: each button's words, or none. An
 * undecided part takes either decision. A decided one takes the other alone: the core refuses a decision that repeats
 * the part's status, so the page offers none. A part in a status this page does not know is offered nothing.
 */
export function partOffers(status: string): { accept: string | null; reject: string | null } {
	switch (status) {
		case 'pending':
		case 'stale':
			return { accept: 'Accept', reject: 'Reject' };
		case 'accepted':
			return { accept: null, reject: 'Reject (take it off its thought)' };
		case 'rejected':
			return { accept: 'Accept (reverse the reject)', reject: null };
		default:
			return { accept: null, reject: null };
	}
}

/** What a decision's form posted, as the page hands it back after a refusal: the row's read, the note typed, and whether force was asked. */
export type PartPosted = { id: string | null; was: string | null; wasAt: string | null; note: string; force: boolean };
/** What the page asks of review_settled_part for a form. */
export type PartReviewInput = { id: string; decision: PartDecision; was: PartWas; was_at?: string; note?: string; force?: true };

/**
 * A decision's form, read: what to ask of the core, or the page's own refusal of a form it cannot read. `field` gives
 * a field's text ('' for none). The id is a uuid; `was` is one of the four statuses; a decided `was` comes with the
 * time of that decision and an undecided one with none (the core refuses either misuse by name, and the page's own
 * forms make neither); a note is trimmed, NUL out (no Postgres text holds one), and at most PART_NOTE_MAX characters;
 * force goes with an accept alone, where the page offered "Accept anyway".
 */
export function partDecisionOf(field: (name: string) => string, decision: PartDecision):
	| { ok: true; posted: PartPosted; input: PartReviewInput }
	| { ok: false; posted: PartPosted; error: string } {
	const id = field('id');
	const was = field('was');
	const wasAt = field('was_at');
	const note = field('note').replaceAll('\0', '').trim();
	const force = decision === 'accept' && field('force') === '1';
	if (!PART_ID.test(id)) return { ok: false, posted: { id: null, was: null, wasAt: null, note, force }, error: 'Name the part to decide: its form carries it.' };
	const posted: PartPosted = { id, was: isWas(was) ? was : null, wasAt: wasAt || null, note, force };
	if (!isWas(was) || (isDecided(was) ? !DECIDED_AT.test(wasAt) : wasAt !== ''))
		return { ok: false, posted: { ...posted, was: null, wasAt: null }, error: 'The form does not say what this page showed of the part: its status and, for a decided part, the time of that decision. Open the list again and decide from the part’s row.' };
	if (note.length > PART_NOTE_MAX) return { ok: false, posted, error: `A note is at most ${PART_NOTE_MAX.toLocaleString('en-US')} characters; this one is ${note.length.toLocaleString('en-US')}.` };
	return { ok: true, posted, input: { id, decision, was, ...(wasAt ? { was_at: wasAt } : {}), ...(note ? { note } : {}), ...(force ? { force: true as const } : {}) } };
}

/**
 * Why a part is flagged for who wrote the thought that shows it, in the tool's own words (render.ts's partWriterWhy,
 * which test-server [40] holds this to): the core refuses an accept of such a part without force (PR 3b-5).
 */
export const partWriterWhy = (w: { captureOnly: boolean; lowerTrust: boolean }): string =>
	[w.captureOnly && "its text is a capture-only key's", w.lowerTrust && 'its trust is below that of the thought that holds the statement'].filter(Boolean).join(' and ');

const sideOf = (v: unknown): 'older' | 'newer' | null => (v === 'older' || v === 'newer' ? v : null);

/**
 * What a decision that landed leaves in the page's flash cookie, from the core's answer:
 * `accept.<id>.<status before>.<forced 1|0>.<the showing side force waived the writer's check for, or ->.<capture-only 1|0><lower trust 1|0>`,
 * or `reject.<id>.<status before>`. Words and digits alone: the page says the sentences (partDone).
 */
export function partFlash(decision: PartDecision, id: string, body: unknown): string {
	const v = (body ?? {}) as { previousStatus?: unknown; forced?: unknown; writerForced?: { shownBy?: unknown; captureOnly?: unknown; lowerTrust?: unknown } | null };
	const before = typeof v.previousStatus === 'string' && isWas(v.previousStatus) ? v.previousStatus : 'pending';
	if (decision === 'reject') return `reject.${id}.${before}`;
	// The flag force waived, where the answer names its side and a cause: the one without the other is no flag here.
	const w = v.writerForced ?? null;
	const side = w ? sideOf(w.shownBy) : null;
	const why = w && side ? `${w.captureOnly === true ? 1 : 0}${w.lowerTrust === true ? 1 : 0}` : '00';
	const flagged = side !== null && why !== '00';
	return `accept.${id}.${before}.${v.forced === true ? 1 : 0}.${flagged ? side : '-'}.${flagged ? why : '00'}`;
}

/**
 * What the flash cookie says, read back into the page's words; null for anything that is not a flash this module
 * writes. An accept: what the brain's reads now show, that no thought was written, and what force waived where it
 * did (a moved text, which the part records; who wrote the showing thought, which it does not). A reject: that the
 * statement stands, or that an accepted part is off its thought.
 */
export function partDone(value: string): string | null {
	const [op, id, before, forced, side, why, ...rest] = value.split('.');
	if (!PART_ID.test(id ?? '') || !isWas(before ?? '')) return null;
	const was = before === 'rejected' ? ', which was rejected' : before === 'stale' ? ', which was stale' : before === 'accepted' ? ', which was accepted' : '';
	if (op === 'reject') {
		if (forced !== undefined) return null;
		return before === 'accepted'
			? `Rejected part ${id}, which was accepted: it is no longer shown on its thought, and what its accept recorded is cleared. No thought was written.`
			: before === 'rejected' ? null : `Rejected part ${id}${was}: the statement stands, and the pass does not propose it for this pair again.`;
	}
	if (op !== 'accept' || before === 'accepted' || (forced !== '1' && forced !== '0') || rest.length > 0) return null;
	const shownBy = side === '-' ? null : sideOf(side);
	if ((side !== '-' && !shownBy) || !/^[01]{2}$/.test(why ?? '') || (shownBy === null) !== (why === '00')) return null;
	return `Accepted part ${id}${was}: fetch now shows it on the thought that holds its statement, while that text says it, and search and list results mark that thought. No thought was written.` +
		(forced === '1' ? ' The accept was forced over a text edited since the part was judged, and the part records that.' : '') +
		(shownBy ? ` The accept was forced over who wrote the ${shownBy} thought, whose words show the part settled (${partWriterWhy({ captureOnly: why![0] === '1', lowerTrust: why![1] === '1' })}); the part does not record that.` : '');
}

/** The refusals `force` waives on an accept: the page offers "Accept anyway" after one. */
const FORCEABLE = new Set(['REFUSED_EDITED_SINCE', 'REFUSED_PART_WRITER']);
/** Whether the page offers "Accept anyway" after this refusal: one force waives, on an accept not already forced. */
export const partForceable = (code: string | undefined, decision: PartDecision, forced: boolean): boolean => decision === 'accept' && !forced && FORCEABLE.has(code ?? '');

/** A status off the wire in the page's words: one of the four, or said to be unknown here. */
const statusSaid = (v: unknown): string => (typeof v === 'string' && isWas(v) ? v : 'in a status this page does not know');

/**
 * A refusal of the core's in the page's words, by its code and the facts beside it (the tool's sentences, in
 * render.ts's renderReviewPart, said for a page): undefined for a code this page has no words for. `was` is the
 * status the form carried, which says whether a reject is still a choice. A part that is no longer as the page
 * showed it is not given its decision's time here either: the row, listed again under the refusal, shows who decided
 * it and with what note, and its own form carries the read a decision is then made on. What such a refusal says of
 * that row is partReread's, said only where the page lists the row (review pass 2).
 */
export function partRefusal(code: string | undefined, facts: Record<string, unknown>, decision: PartDecision, was: string | null): string | undefined {
	const rejectedNow = (status: unknown) => (status ?? was) === 'rejected';
	switch (code) {
		case 'NOT_FOUND':
			return 'No such part: a thought it names is gone, or the pass judged its statement again at a text that moved, which is another part with another id. The list below is current.';
		case 'REFUSED_PART_STALE_READ': {
			const status = statusSaid(facts.status);
			if (facts.sameStatus === true) return `This part is ${status}, as this page showed it, but it was decided again since.`;
			const cause = isDecided(String(facts.status)) ? ' (a reviewer decided it since)' : facts.status === 'stale' ? ' (a rebuild set it stale since)' : '';
			return `This part is not as this page showed it: it is ${status} now${cause}.`;
		}
		case 'REFUSED_PART_ALREADY_DECIDED': {
			// The status a repeat is refused at is the one its decision would make: said from the decision.
			const status = decision === 'accept' ? 'accepted' : 'rejected';
			return facts.sinceRead === true
				? `This part is already ${status}: a reviewer made that decision since this page showed it, so there is nothing to do.`
				: `This part is already ${status}; the decision would change nothing.`;
		}
		case 'REFUSED_EDITED_SINCE': {
			const which = facts.olderEdited === true && facts.newerEdited === true ? 'older and newer thoughts have' : facts.olderEdited === true ? 'older thought has' : facts.newerEdited === true ? 'newer thought has' : 'text of one of its thoughts has';
			return `The ${which} been edited since this part was judged, so it was judged at a text that has since changed. Each quote is shown in its thought’s text as the text stands, and says so where it is no longer there. Read both: accept anyway if the part still holds${rejectedNow(undefined) ? '; left as it is, it stays rejected' : ', reject it if it does not, or leave it to the pass, which takes a waiting part up where it can'}.`;
		}
		case 'REFUSED_PART_WRITER': {
			const shownBy = sideOf(facts.shownBy);
			const why = partWriterWhy({ captureOnly: facts.captureOnly === true, lowerTrust: facts.lowerTrust === true });
			return `An accept would settle this statement on the word of the ${shownBy ? `${shownBy} thought` : 'thought that shows it'}${why ? `, and ${why}` : ', and the brain flags who wrote it'}. Read both thoughts and who wrote each (the fetch tool names a thought’s writer on its By: line); accept anyway if the part still holds${facts.edited === true ? ' (that also accepts over a text edited since the part was judged)' : ''}${rejectedNow(facts.status) ? '; left as it is, it stays rejected' : ', or reject it'}.`;
		}
		case 'REFUSED_REVIEW_ARGUMENT':
			return `The brain refused the ${decision}’s arguments (${typeof facts.problem === 'string' && /^[a-z_]{1,40}$/.test(facts.problem) ? facts.problem : code}).`;
		default:
			return undefined;
	}
}

/**
 * What a refusal for a part no longer as the page showed it says of the part's row, for the page to say beside that
 * row and nowhere else; null for every other refusal. Review pass 2: these sentences were the refusal's own last
 * words, so a refusal said at the top, of a part the list no longer holds, sent its reader to a row that was not
 * there. That is the common case: the default list is the pending, and a part decided since has left it.
 */
export function partReread(code: string | undefined, facts: Record<string, unknown>): string | null {
	if (code === 'REFUSED_PART_STALE_READ')
		return facts.sameStatus === true ? 'Its row shows who decided it, when and with what note: read it, then decide from the row as it is now.' : 'Its row shows it as it is now: read it, then decide from there.';
	if (code === 'REFUSED_PART_ALREADY_DECIDED' && facts.sinceRead === true) return 'Its row shows who decided it and with what note.';
	return null;
}

/**
 * The status a refusal says the part is in now, where it says one this page knows: what a refusal with no row to
 * stand beside names, with that status's list, so its reader has somewhere to look (review pass 2). The two refusals
 * of a part no longer as read carry it, and so does a plain repeat's, which has the second's code; null for every
 * other.
 */
export function partNow(code: string | undefined, facts: Record<string, unknown>): PartWas | null {
	if (code !== 'REFUSED_PART_STALE_READ' && code !== 'REFUSED_PART_ALREADY_DECIDED') return null;
	return typeof facts.status === 'string' && isWas(facts.status) ? facts.status : null;
}

/**
 * Whether a decision that did not land may have been made all the same: the brain did not answer in time, the
 * connection was lost after the decision was sent, or the brain answered a fault. A refusal, a decision never sent
 * and a form the page itself refused were not made. Review pass 2: the line at the top of the page said "refused,
 * and nothing was written" of every decision that did not land, a timed-out one among them, whose row says the part
 * may already be decided. Each of the three is a 5xx (rest.ts's write answers 504 for a timeout and 502 for a lost
 * connection), and so is a decision never sent, which is the one told apart by its code.
 */
export const partUnsure = (code: string | undefined, status: number): boolean => status >= 500 && code !== 'GUI_UNREACHABLE';

/**
 * What a decision that did not land hands the page: the part it named (null for none), which decision it was (null
 * where no form was read), the read and the note its form carried, whether force would waive the refusal, whether
 * the part is gone, what to say of the part's row beside it (partReread), the status the part is in now where the
 * refusal says (partNow), whether the decision may have been made all the same (partUnsure), and the refusal's
 * words. One shape, so the page reads each field of every refusal.
 */
export type PartRefused = { id: string | null; decision: PartDecision | null; was: string | null; wasAt: string | null; note: string; forceable: boolean; gone: boolean; reread: string | null; now: PartWas | null; unsure: boolean; error: string };
export const partRefused = (r: Partial<PartRefused> & { error: string }): PartRefused => ({ id: null, decision: null, was: null, wasAt: null, note: '', forceable: false, gone: false, reread: null, now: null, unsure: false, ...r });
