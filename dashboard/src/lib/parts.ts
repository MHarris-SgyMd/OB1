// The settled parts page's rows (SMD-4446 PR 3d-1): one part of the core's listing (list_settled_parts) as the page
// shows it, and no more. A settled part is a statement in one thought that the other thought of its pair shows is no
// longer true or no longer open; both thoughts stand whatever is decided. The words are the listing's own
// (server-portable/render.ts's partBlock and partQuoteText), which the GUI does not import.
//
// Pure, and shared by the server's load and the suites: nothing here reads the session or the environment. Its
// imports are a module that imports nothing and the core's types, which are erased, so a suite runs it as it stands.

import { oneLine } from './format';
import type { PartsResult } from './types';

type Part = PartsResult['parts'][number];

/** The statuses the page's filter takes: the core's, and `all`. */
export const PART_STATUSES = ['pending', 'accepted', 'rejected', 'stale', 'all'] as const;
/** The page's filters' defaults, which its address leaves out. */
export const PARTS_DEFAULTS = { status: 'pending', limit: 25 } as const;
/**
 * The core's cursor, as Next carries it in `after`: base64url, at most 512 characters (core/list-cursor.ts). One of
 * another shape starts the list again; one made under other filters is the core's to refuse.
 */
export const PARTS_CURSOR = /^[A-Za-z0-9_-]{1,512}$/;
/**
 * How much text either side of a quote the listing gives at most (part-listing.ts's PART_CONTEXT): a context that long
 * was cut from a longer text, and is marked so; a shorter one reached the text's edge.
 */
export const PART_CONTEXT = 120;
/** How much of a quote, a reason or a note the page shows on its one line, as the proposals page shows a reason. */
export const PART_TEXT_MAX = 300;
/** What a part's group says of its statement (part-listing.ts's PART_GROUP_WORDS); typed by the core's groups, so a new one fails the check. */
export const PART_GROUP_WORDS: Record<Part['group'], string> = { no_longer_holds: 'no longer holds', done_or_settled: 'done or settled' };
/** The words a reviewer's kind may be (core/filter.ts's SAID_BY), written out so this module imports nothing of the server's. */
const KINDS = ['operator', 'agent', 'ingested'];
/** A whole-thought proposal's statuses, and its verdict in the listing's words (render.ts's wholeVerdictWords). */
const WHOLE_STATUSES = ['pending', 'accepted', 'rejected', 'stale'];
const VERDICT_WORDS: Record<string, string> = {
	newer_supersedes_older: 'the newer thought supersedes the older',
	older_supersedes_newer: 'the older thought supersedes the newer',
};

/**
 * One of a part's two quotes as the page shows it: the quote's own words, the text before and after it in its thought
 * as the thought stands, each on one line, and where it was found. `in`: the text holds the row's characters, and
 * `lead` and `trail` are its context, an ellipsis where the listing cut one. `folded`: the text holds the quote only
 * in other capitals or spacing. `gone`: the text no longer holds it. The last two have no context.
 */
export type QuoteShown = { words: string; lead: string; trail: string; state: 'in' | 'folded' | 'gone' };

export function quoteShown(q: Part['statement']): QuoteShown {
	const words = oneLine(q.text, PART_TEXT_MAX);
	if (q.before === null || q.after === null) return { words, lead: '', trail: '', state: q.inText ? 'folded' : 'gone' };
	const cut = (c: string) => [...c].length >= PART_CONTEXT;
	// The contexts are the thought's text: one line each, the space between a context and its quote the text's own.
	const before = oneLine(q.before, 2 * PART_CONTEXT);
	const after = oneLine(q.after, 2 * PART_CONTEXT);
	return {
		words,
		lead: before ? `${cut(q.before) ? '…' : ''}${before}${/\s$/.test(q.before) ? ' ' : ''}` : '',
		trail: after ? `${/^\s/.test(q.after) ? ' ' : ''}${after}${cut(q.after) ? '…' : ''}` : '',
		state: 'in',
	};
}

const kindWord = (v: string | null | undefined): string | null => (v != null && KINDS.includes(v) ? v : null);

/**
 * A part as the page shows it. Every text a thought, a judge or a reviewer wrote is one line, cut; a word the page
 * prints is kept only when it is one the core's listing would print. `waits` says why an undecided part is not a
 * reviewer's to read yet (the pass takes it up); `movedSince`, that an accepted part's text has moved since it was
 * judged; `whole`, the whole-thought proposal on the same pair.
 */
export function partRow(p: Part) {
	const decided = p.status === 'accepted' || p.status === 'rejected';
	const moved = p.older.edited || p.newer.edited;
	const side = (label: 'older' | 'newer') => {
		const s = p[label];
		const holds = p.holder === label;
		return { label, id: s.id, created_at: s.created_at, edited: s.edited, holds, quote: quoteShown(holds ? p.statement : p.shownBy), begins: oneLine(s.head, 100) };
	};
	const w = p.whole;
	return {
		id: p.id,
		status: p.status,
		// A group this page does not know (a core ahead of it) is said as settled, as the reads say it.
		group: Object.hasOwn(PART_GROUP_WORDS, p.group) ? PART_GROUP_WORDS[p.group] : null,
		word: oneLine(p.word, 40),
		reason: oneLine(p.reason, PART_TEXT_MAX),
		judgeKey: oneLine(p.judgeKey, 120),
		judgedAt: p.judgedAt,
		decided,
		reviewedAt: decided ? p.reviewedAt : null,
		reviewNote: decided && p.reviewNote !== null ? oneLine(p.reviewNote, PART_TEXT_MAX) : null,
		// Who decided an accepted or rejected row: a key's name on one line, its kinds held to the words.
		reviewer: decided && p.reviewer ? { name: p.reviewer.name ? oneLine(p.reviewer.name, 80) : null, agentRecorded: p.reviewer.agentRecorded, kind: kindWord(p.reviewer.kind), kindNow: kindWord(p.reviewer.kindNow) } : null,
		waits: decided ? null : p.status === 'stale' ? (moved ? 'stale-moved' : 'stale') : moved ? 'moved' : null,
		movedSince: p.status === 'accepted' && moved,
		whole: w
			? {
					id: w.id,
					status: WHOLE_STATUSES.includes(w.status) ? w.status : null,
					verdict: VERDICT_WORDS[w.verdict] ?? 'one is out of date, which not stated',
					// While accepted: the side the acceptance made stand.
					stands: w.status === 'accepted' && w.supersedingId ? (w.supersedingId === p.newer.id ? 'newer' : w.supersedingId === p.older.id ? 'older' : null) : null,
				}
			: null,
		sides: [side('older'), side('newer')],
	};
}

export type PartRow = ReturnType<typeof partRow>;
