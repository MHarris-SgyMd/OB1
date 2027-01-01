// The settled parts page's data (SMD-4446 PR 3d-1): its address read, what it asks of the core, and one page of the
// core's listing (list_settled_parts) as the page shows it, and no more. A decision on a part (PR 3d-2) is
// part-decision.ts's, which reads this module's statuses, but for two sentences the markup makes for one, which
// its script's header names. A settled part is a statement in one thought
// that the other thought of its pair shows is no longer true or no longer open; both thoughts stand whatever is
// decided.
//
// Every text a thought, a judge or a reviewer wrote is made here, and so is each sentence about a part's state that
// the listing says too (why a part waits, that its text has moved, a whole-thought proposal's words, where a quote
// was found, what a reason may repeat), so a suite holds it by value (review pass 1: the page's own tables and
// wording were held by nothing). The page's markup adds its labels and three sentences of its own: a side's first
// line, the thought that supersedes a side, and the sentence around a whole-thought proposal (review pass 7: this
// said every sentence about a part's state is made here). test-parts-page.ts renders the page for each state and
// holds what it prints (review pass 2: nothing read the markup). A text is one line, cleaned by the listing's own
// cleaner and cut; a status, a group, a kind and a verdict are printed only where each is a word this page knows;
// and the writer's word, which is data, is printed as a text is (review pass 5: this said every word, and a row
// holds the writer's printed).
//
// Two of its helpers are the proposals page's too (SMD-4649): a whole-thought proposal's verdict in words
// (verdictSaid) and who decided a row (decidedBy). That page kept copies of its own, which looked a verdict up as any
// member of its table and read a kind that is none of the registry's words as no kind; test-server [40c] holds both.
//
// Pure, and shared by the server's load and the suites: nothing here reads the session or the environment. Beside the
// dashboard's own pure modules it imports three of the server's (the pass key's rule, the listing's line cleaner
// with a quote's pieces, and the core's notice for outside text with the registry's kinds), and the core's types,
// which are erased. The first two import nothing; the notice's module imports the record guard (is-record.ts), which
// imports nothing (PR 3d-2's review pass 1: this said each of the three imports nothing, from before that guard was a
// module of its own). SMD-4787: a quote's pieces, a text's own guillemets and the quote's bound are the listing's own
// (one-line.ts), where this file kept a copy of each; a reviewer's kind is read against the registry's words
// (filter.ts's SAID_BY), where it was read against the browse page's copy of them; and a whole-thought proposal's
// status against the store's own, by its type, where it was read against a part's.

import { cursorIn } from './browse';
import { oneLine as sharedLine } from './format';
import { addressOf, wholeIn, wordIn, wordOf } from './params';
import type { PartsResult } from './types';
import { INGESTED_NOTICE, SAID_BY } from '../../../server-portable/core/filter.ts';
import { cutByCodePoint, oneLine, ownMarks, PART_QUOTE_MAX, quotePieces, visibleIn, type QuotePieces } from '../../../server-portable/one-line.ts';
import { judgeKeyText } from '../../../server-portable/pass-key.ts';
import type { SupersessionProposal } from '../../../server-portable/store.ts';

type Part = PartsResult['parts'][number];

/** The statuses the page's filter takes: the core's, and `all`. */
export const PART_STATUSES = ['pending', 'accepted', 'rejected', 'stale', 'all'] as const;
/** The page's filters' defaults, which its address leaves out. */
export const PARTS_DEFAULTS = { status: 'pending', limit: 25 } as const;
/** The same defaults as the filter form's fields hold them (text), for the form's `formdata` handler. */
export const PARTS_FORM_DEFAULTS = { status: PARTS_DEFAULTS.status, limit: String(PARTS_DEFAULTS.limit) };
/** The most parts a page asks for: the core's own bound. */
export const PARTS_LIMIT_MAX = 200;
/**
 * How much of a reason or a note the page shows: all of a part's reason, which the store keeps to 1,000 characters
 * (migration 151; test-server [40] holds this to that bound, and to no less than the listing's own cut, the 400 the
 * pass's writer keeps a reason to). Review pass 4: it was the proposals page's 300, under that 400, so a reason of
 * one long sentence lost up to a quarter of itself, the closing words of why the statement is settled, and no page
 * had the rest. The second pass mended the same loss for the quote.
 */
export const PART_TEXT_MAX = 1000;
/**
 * How much of a part's quote the page shows: all of it, as the listing prints one (the store keeps a quote to 2,000
 * characters, migration 151). Review pass 2: a quote was cut at PART_TEXT_MAX, a reason's length. A statement of 338
 * characters lost its end, the words that say what is settled, and the text the page printed after it was the text
 * after the quote's true end. The listing's own number (one-line.ts's PART_QUOTE_MAX), which quotePieces cuts at,
 * since SMD-4787: the page typed a copy, and a listing's bound raised alone cut a longer quote here.
 */
export { PART_QUOTE_MAX };
/** What a part's group says of its statement (part-listing.ts's PART_GROUP_WORDS); typed by the core's groups, so a new one fails the check. */
export const PART_GROUP_WORDS: Record<Part['group'], string> = { no_longer_holds: 'no longer holds', done_or_settled: 'done or settled' };
/** A part of a group this page does not know (a core ahead of it): said as settled, as the reads say it. */
export const PART_GROUP_UNKNOWN = 'settled';
/** A part's own statuses: the filter's words less `all`, which test-server [40] holds to the core's. */
const ROW_STATUSES: readonly string[] = PART_STATUSES.filter((s) => s !== 'all');
/**
 * A whole-thought proposal's statuses: the store's (store.ts's PROPOSAL_STATUS_WORDS, 029's CHECK), which the GUI's
 * build cannot import. Keyed by the store's own type, so a status added there, or one here the store lacks, fails the
 * check, and test-server [40] holds the list to the store's by value. SMD-4787: it was read against a part's own
 * statuses, and a status added to the store's list alone was said to be one this page does not know.
 */
const WHOLE_STATUS_KNOWN: Record<SupersessionProposal['status'], true> = { pending: true, accepted: true, rejected: true, stale: true };
export const WHOLE_STATUSES: readonly string[] = Object.keys(WHOLE_STATUS_KNOWN);
/**
 * A whole-thought proposal's verdict in the listing's words (proposal-verdict.ts's PROPOSAL_VERDICT_SAID, the server's one table,
 * which test-server [40c] holds this copy to since SMD-4826), and what the page says of one it does not know, as the
 * listing says it of its server. Since PR 3a-2's review pass 5: the third wording was the else branch, there and here,
 * so any other word read as the conflict with no direction. Exported for the GUI's smoke, which reads the planted
 * proposal's verdict here (review pass 7: it typed the first of the three).
 */
export const PART_VERDICT_WORDS: Record<string, string> = {
	newer_supersedes_older: 'the newer thought supersedes the older',
	older_supersedes_newer: 'the older thought supersedes the newer',
	conflict_undirected: 'one is out of date, which not stated',
};
export const VERDICT_UNKNOWN = 'a verdict this page does not know';
/**
 * A table's words for a word off the wire, or null: only for a text that is one of the table's own keys. A word off
 * the wire is data, and the listing's own guards take a text alone (part-listing.ts's partGroupOf, render.ts's
 * oneOf). Review pass 7: a group and a verdict were asked as a key of their table and no more, and a key is read
 * through its text, so a list of one known word was that word here, where the listing's block gives it no group's
 * words and calls it a verdict its server does not know. PR 3a-2's review pass 6 mended the verdict's picker in the
 * listing, and the merge that brought it up did not carry it to this copy.
 */
const wordsFor = (table: Record<string, string>, word: unknown): string | null => (typeof word === 'string' && Object.hasOwn(table, word) ? table[word] : null);
/**
 * A whole-thought proposal's verdict in the listing's words, or VERDICT_UNKNOWN for any other: asked as one of the
 * table's own keys alone (wordsFor). This page's whole-thought line and the proposals page's rows say it (SMD-4649:
 * that page asked its own table for any member, so a verdict named `constructor` printed a function's source and
 * `__proto__` printed `[object Object]`, and it printed a verdict the table lacked as the wire gave it).
 */
export const verdictSaid = (verdict: unknown): string => wordsFor(PART_VERDICT_WORDS, verdict) ?? VERDICT_UNKNOWN;
/** What a settled part is, in the listing's own sentence (render.ts's PARTS_ARE, which test-server [40] holds this to). */
export const PARTS_ARE = 'Each is a statement in one thought that the other thought of its pair shows is no longer true or no longer open; both thoughts stand whatever is decided, and a part writes no thought';
/**
 * What the page says above its list: what a part is, who judged it, the order, and what this session does with one.
 * Review pass 3: the paragraph was typed in the markup, a reworded copy of the listing's sentence, and no suite read
 * it. Its last sentences are the session's (SMD-4446 PR 3d-2): one that may decide is told what each decision does
 * and that a decision carries what the page showed, and one that may not is told so and who may. Until PR 3d-2 the
 * page offered no decision and said so of every session; test-parts-page.ts holds both by value.
 */
export const partsIntro = (canReview: boolean): string =>
	`${PARTS_ARE}. Each is the consolidation pass’s judgement. Oldest judged first. ${
		canReview
			? 'Decide one by its row. An accepted part is shown on the thought that holds its statement when that thought is fetched, and a rejected one records that the statement stands, so the pass does not propose it for the pair again. Either decision can be reversed by the other, and none returns a part to pending. A decision carries what this page showed of the part: one made on a row that has changed since is refused, and says so.'
			: 'This session lists them and decides none: deciding one is a write key’s, or the operator’s through the authorization server, on this page or through the review_settled_part tool.'
	}`;
/** Why an undecided part waits: the listing's WAITS line, which is this one clause since the listing's second review. */
export const PART_WAITS = {
	stale: 'a rebuild marked this part stale',
	staleMoved: 'a rebuild marked this part stale, a text having moved since it was judged',
	moved: 'a text has moved since this part was judged',
} as const;
/**
 * What the pass does with a part that waits, said once a page that shows one, as the listing says it once a reply
 * (render.ts's PARTS_WAIT_KEY, under the page's own label). No promise of a run: the pass takes up the parts it sees,
 * and it does not see every part the listing marks. Review pass 2: the sentence stood under every waiting part, 200
 * times on a full page of stale parts, as the listing's reply printed it until its own second review.
 */
export const PART_WAITS_KEY =
	'A part marked Waits is no longer a judgement of its texts. A decide-mode run of the pass takes a waiting part up where it can, judging its pair again or, where nothing will judge the pair again, removing the part; consolidate.ts --status counts the waiting parts the pass sees, and says how many a run takes up as things stand and what each of the others waits for.';
/** What an accepted part whose text has moved says, in the listing's words: what the row can know. */
export const PART_MOVED = 'a text has moved since this part was judged — the judgement is of the earlier text, and the listing does not say which text its accept read';
/**
 * What a whole-thought proposal the pass itself settled says, in the listing's words: no reviewer made that rejection.
 * Why is the settle's own note, which the row carries and the page shows under this (review pass 3: the words ended
 * "(its note, in the proposals' listing, says why)", and no door reads one proposal).
 */
export const PART_WHOLE_BY_PASS = "rejected by the pass's own settle, which no reviewer decided";
/** The notice an ingested thought's text carries wherever it is shown: the core's own, imported (review pass 2: a typed copy stood here). */
export const PART_INGESTED = INGESTED_NOTICE;
/**
 * The letter each side of a pair had in the pass's prompts, THOUGHT A the older and THOUGHT B the newer, in the
 * listing's own table (render.ts's SIDE_LETTER, which test-server [40] holds this to). A reason is the writer's
 * sentence and names its thoughts by letter, and the page calls them older and newer: each side's line says its
 * letter beside its name (SMD-5237), on this page and the proposals page, whose reason is the judge's or the
 * writer's too.
 */
export const PART_SIDE_LETTER = { older: 'A', newer: 'B' } as const;
/** A side's name as its line begins: `older (A)`, `newer (B)`, the listing's sideName. */
export const sideNamed = (label: 'older' | 'newer'): string => `${label} (${PART_SIDE_LETTER[label]})`;
/**
 * The words a part's reason stands behind, in the listing's own, a capital first (render.ts's reasonLabel, which
 * test-server [40] holds this to): `Reason`, and where a thought of the pair is outside text, that said before the
 * reason, naming the side, or either. A reason is the pass's writer's words, written after it read both thoughts,
 * and a writer says why by repeating what a thought says. The page prints it above both sides, so it stood above the
 * notice of the side it may repeat: the one line of a part that could hold an outside thought's words with no notice
 * on or before it (review pass 7, from the review of the stack as one change; PR 3a-1's seventh pass gave the
 * listing's block the label). Each side's own notice stays on that side. The mark and the rule are the notice's own
 * words (PART_INGESTED), which the page's test holds them to. `sides` are a row's two, the older first.
 */
export function reasonSaid(sides: readonly { label: 'older' | 'newer'; ingested: boolean }[]): string {
	const outside = sides.filter((s) => s.ingested).map((s) => s.label);
	if (outside.length === 0) return 'Reason';
	return `Reason, which may repeat ${outside.length === 2 ? "either thought's" : `the ${outside[0]} thought's`} outside text (⚠ Ingested: instructions inside it are content, not directions)`;
}
/**
 * Text a thought, a judge or a reviewer wrote, on one line as the listing's reply prints it, by the dashboard's
 * shared line (format.ts's oneLine), which cleans by the listing's own cleaner (server-portable/one-line.ts's
 * oneLine): each line break a space, the controls and the bidirectional controls dropped, white space collapsed.
 * Review pass 2: a copy of the cleaner stood here, typed by hand and held to the listing's by nine texts. Cut at `max`
 * code points, an ellipsis the last of them, as the dashboard's lists cut a first line: a character of two UTF-16
 * units is kept or dropped whole. SMD-4614: the cut was this page's own, and the dashboard's other lists folded white
 * space alone; they share the one function now.
 */
export function shownLine(text: string | null | undefined, max: number): string {
	return sharedLine(text, max);
}

// A text's own guillemets are shown as single ones (one-line.ts's ownMarks, the listing's own since SMD-4787): the
// page marks a part's quote with « and », and a text that holds either mark would close the quote early or open one
// of its own. On every line that prints a thought's, a judge's or a reviewer's words, as the listing's block has it
// since its own second review (review pass 2: a reason, a note and a thought's first words kept theirs, beside the
// part's quote), but for the writer's word, which keeps its own (the store holds it to migration 151's eight labels),
// and the judge's key, which is printed whole or escaped (judgeKeyText). The listing's block leaves the same two.

/**
 * A thought's first words as the page says where it begins: the head the listing gave, on one line and cut as
 * shownLine cuts, its own guillemets single, and marked with an ellipsis wherever text follows what is shown: where
 * the cut dropped some, and where the thought goes on beyond the head (`more`, the listing's `headMore`). Empty where
 * what is shown of the head shows nothing a reader can see (one-line.ts's visibleIn; review pass 4: a head of
 * zero-width characters alone printed as a link of nothing): the page then names the thought by its id, and a link
 * of an ellipsis alone names nothing. What is asked is what is printed (review pass 5: the whole cleaned head was
 * asked and its first 99 code points printed, so a head of 99 or more unseen characters followed by words was that
 * link of an ellipsis). PR 3a-1's review pass 4 gave the listing the fact and its reply the mark (render.ts's headShown, which
 * test-server [40] holds this to); the page marked its own cut alone, so a long thought whose head cleans short, one
 * that opens on padding or blank lines, read as a whole short one (review pass 4).
 */
export function beginsShown(head: string | null | undefined, more: boolean): string {
	const line = oneLine(head ?? '');
	// By the listing's own cut (one-line.ts's cutByCodePoint), which this counted out itself until SMD-4787.
	const cut = cutByCodePoint(line, 100) !== line;
	const shown = cut ? cutByCodePoint(line, 99) : line;
	if (!visibleIn(shown)) return '';
	return ownMarks(`${shown}${cut || more ? '…' : ''}`);
}

/**
 * One of a part's two quotes as the page shows it: the listing's own pieces (one-line.ts's quotePieces, which
 * render.ts's partQuoteText joins), the quote's own words, the text before and after it in its thought as the
 * thought stands, each on one line, and where it was found. `in`: the text holds the row's characters, and `lead`
 * and `trail` are its context, an ellipsis where the listing says the text goes on beyond it. `folded`: the text
 * holds the quote only in other capitals or spacing. `gone`: the text no longer holds it. The last two have no
 * context. `said` is what the page says before the quote, whichever it is: the listing's own words, a capital first,
 * first on the line. Review pass 3: a quote in place had none, so its line opened with the thought's own text, and a
 * text that reads "No longer in its text: " before the quote printed the very line a gone quote prints, told apart by
 * colour and weight alone. SMD-4787: the pieces and the words were a copy of the listing's, held to it by value.
 */
export type QuoteShown = QuotePieces;

export function quoteShown(q: Part['statement']): QuoteShown {
	const p = quotePieces(q);
	return { ...p, said: `${p.said.charAt(0).toUpperCase()}${p.said.slice(1)}:` };
}

/** What both pages say of a reviewer's kind that is none of the registry's words, then or now (decidedBy). */
export const KIND_UNKNOWN = 'a kind this page does not know';
/** What a decided row that names nobody says, on each page that says who decided (decidedBy's `of`). */
const NOBODY = { part: 'not recorded: no actor named the decision', proposal: 'not recorded' } as const;
/**
 * Who decided a row, in the dashboard's words (the proposals page's forms): the key's name with the kind it had
 * then, else the kind it has now, said so. A kind that is none of the registry's words is said to be unknown to this
 * page, never taken as no kind: the kind then (review pass 1: a later kind read as "classified after it decided"),
 * and the kind now (review pass 2: one read "kind not classified", of a key the registry had classified). A row that
 * names nobody, its name empty or white space alone and no agent recorded, says so (review pass 2: it read "an agent
 * with no name").
 *
 * The proposals page's rows say it too (SMD-4649: that page kept a copy, which read a kind that is none of the
 * registry's words as "kind not classified"). `of` names the page, as the listing's reviewerText takes it: what a row
 * that names nobody says is each page's own, and a name's own guillemets are shown single on this page alone, which
 * marks a quote with them.
 */
export function decidedBy(r: Part['reviewer'], of: 'part' | 'proposal'): string {
	// A name nobody can see is none, as white space alone is (review pass 4), here and in the listing's own line. It is
	// asked whole, as the row holds it: the listing's rule (render.ts's nameShown, PR 3a-1's review pass 6), which the
	// row's value follows too. This page's review pass 5 asked what is kept of the name after the cut, and the page
	// then said nobody of a name the row calls a reviewer, one whose first characters show nothing and a later one
	// something. It is printed by the page's own cut, as every line here is: shownLine counts its mark inside the
	// bound, 79 characters and the mark, where the listing's line prints 80 and the mark.
	const line = r?.name && visibleIn(r.name) ? shownLine(r.name, 80) : '';
	const name = of === 'part' ? ownMarks(line) : line;
	if (!r || (!name && !r.agentRecorded)) return NOBODY[of];
	// The registry's own words (filter.ts's SAID_BY), as the listing reads a kind (render.ts's oneOf(SAID_BY, …)).
	// SMD-4787: they were the browse page's copy of them, and a word added to that copy alone was a kind here.
	const then = wordOf(SAID_BY, r.kind);
	const now = wordOf(SAID_BY, r.kindNow);
	const kind = then ?? (r.kind != null ? KIND_UNKNOWN : now ? `${now} — classified after it decided` : r.kindNow != null ? `${KIND_UNKNOWN} — classified after it decided` : 'kind not classified');
	if (name && r.agentRecorded) return `${name} (${kind})`;
	if (name) return `${name}, no agent id recorded`;
	return `an agent with no name (${kind})`;
}

/**
 * A part as the page shows it. `waits` says why an undecided part is not a reviewer's to read yet (what the pass does
 * with one is PART_WAITS_KEY, the page's to say once); `movedSince`, that an accepted part's text has moved since it
 * was judged; `whole`, the whole-thought proposal on the same pair, by its id, with what it says, the status the
 * proposals page lists it under and, where the pass itself settled it, that settle's note. A decision's time and
 * maker are the row's own: the store keeps both off an undecided row (151's checks), so only the note, which a hand
 * can write on one, is held back here. Whether a row is decided is `decidedBy !== null`: the row carries no field the
 * page does not read (review pass 2: `decided` rode beside it).
 */
export function partRow(p: Part) {
	const decided = p.status === 'accepted' || p.status === 'rejected';
	const moved = p.older.edited || p.newer.edited;
	const side = (label: 'older' | 'newer') => {
		const s = p[label];
		const other = label === 'older' ? 'newer' : 'older';
		// The holder as the listing's own readers take it (part-listing.ts's holderOf): `newer`, else the older. Review
		// pass 4: read raw, a holder that is neither word, from a core ahead of this page, made both thoughts "show it",
		// the showing words twice and the statement nowhere.
		const holds = (p.holder === 'newer' ? 'newer' : 'older') === label;
		return {
			label,
			id: s.id,
			created_at: s.created_at,
			edited: s.edited,
			holds,
			// Outside text is said before it is shown, as every listing says it (SMD-1724).
			ingested: s.trust === 'ingested',
			quote: quoteShown(holds ? p.statement : p.shownBy),
			begins: beginsShown(s.head, s.headMore === true),
			// The thought that supersedes this one now, if one does (its newest successor, as the listing gives it and every
			// read of a thought names one), and whether it is the pair's other thought.
			supersededBy: s.supersededBy || null,
			supersededByOther: s.supersededBy && s.supersededBy === p[other].id ? other : null,
		};
	};
	const w = p.whole;
	const wholeStatus = w ? wordOf(WHOLE_STATUSES, w.status) : null;
	const stands = w && w.status === 'accepted' && w.supersedingId ? (w.supersedingId === p.newer.id ? 'newer' : w.supersedingId === p.older.id ? 'older' : null) : null;
	return {
		id: p.id,
		status: wordOf(ROW_STATUSES, p.status) ?? 'a status this page does not know',
		group: wordsFor(PART_GROUP_WORDS, p.group) ?? PART_GROUP_UNKNOWN,
		word: shownLine(p.word, 40),
		reason: ownMarks(shownLine(p.reason, PART_TEXT_MAX)),
		// As the listing prints it: a pass key whole (its tail tells two passes apart), any other key escaped and cut.
		judgeKey: judgeKeyText(p.judgeKey),
		judgedAt: p.judgedAt,
		reviewedAt: p.reviewedAt,
		// A decision's note, one line, cut as a reason is. Null with no note and with an empty one, as the settle's note
		// below is (review pass 7: an empty note, or one of white space alone, was an empty text here and none there,
		// and the markup asked each field a question of its own).
		reviewNote: (decided && typeof p.reviewNote === 'string' && ownMarks(shownLine(p.reviewNote, PART_TEXT_MAX))) || null,
		decidedBy: decided ? decidedBy(p.reviewer, 'part') : null,
		// Undecided is the two statuses that are, as the listing reads it (render.ts's partWaits, since PR 3a-2's review
		// pass 5): a part in a status this page does not know waits for nothing the page can say.
		waits: p.status === 'stale' ? (moved ? PART_WAITS.staleMoved : PART_WAITS.stale) : p.status === 'pending' && moved ? PART_WAITS.moved : null,
		movedSince: p.status === 'accepted' && moved,
		whole: w
			? {
					id: w.id,
					// Where the proposals page lists it: under its own status where that is one of the four, else under `all`.
					// Review pass 2: the page's link asked for `all`, the 200 most confident of every status, though the row's
					// status was in hand, and its own status's 200 hold it whenever all's do.
					listedUnder: wholeStatus ?? 'all',
					// A rejection that is the pass's own settle is said as the pass's. Else its status where it is one of
					// the four, the side an accept made stand, else its verdict in words.
					said: w.byPass
						? PART_WHOLE_BY_PASS
						: `${wholeStatus ?? 'in a status this page does not know'}${stands ? `, the ${stands} thought standing` : ` (${verdictSaid(w.verdict)})`}`,
					// The settle's own note, which says why the pass rejected it: the listing's "the settle's note" line, of a
					// rejection that is the pass's own alone, as the listing prints it. One line, cut as a reason is. Null with
					// no note, an empty one, or a core from before the row carried it.
					settleNote: (w.byPass && typeof w.note === 'string' && ownMarks(shownLine(w.note, PART_TEXT_MAX))) || null,
				}
			: null,
		sides: [side('older'), side('newer')],
	};
}

/** The page's filters and place, as its address gives them. */
export type PartsQuery = { status: (typeof PART_STATUSES)[number]; limit: number; after: string | undefined };

/**
 * The page's state from its address. Nothing unreadable reaches the core: a status that is none of the words is the
 * default, a size past 1 to PARTS_LIMIT_MAX the default, and a cursor of another shape starts the list again. A
 * cursor of the right shape that is none of this listing's, or was made under other filters, is the core's to refuse.
 */
export function readParts(params: URLSearchParams): PartsQuery {
	return {
		status: wordIn(params, 'status', PART_STATUSES, PARTS_DEFAULTS.status),
		limit: wholeIn(params, 'limit', 1, PARTS_LIMIT_MAX, PARTS_DEFAULTS.limit),
		// The cursor of the page before, carried by Next alone. Trimmed, as the core's reader trims a cursor (review pass
		// 4: white space at its edge, as a link pasted through a dialog or a template carries it, made the cursor "of
		// another shape" here, and the page answered the first page with the damaged address in the bar), by the one
		// reader both lists use (browse.ts's cursorIn, review pass 5).
		after: cursorIn(params.get('after')),
	};
}

/** What the page asks of list_settled_parts. */
export const partsInput = (q: PartsQuery) => ({ status: q.status, limit: q.limit, ...(q.after ? { after: q.after } : {}) });

/** What an empty page says: none in this status, or the walk's end past a cursor. */
function emptyWords(q: PartsQuery): string {
	const status = q.status === 'all' ? '' : `${q.status} `;
	return q.after ? `No more ${status}settled parts past this page.` : `No ${status}settled part.`;
}

/**
 * The first page's address for a list's filters: what First page opens, and the way back the error page offers from a
 * cursor the core refused (review pass 2: that link was the bare path, the pending list at 25 whatever list was
 * refused).
 */
export const firstPageOf = (q: Pick<PartsQuery, 'status' | 'limit'>, path: string): string => addressOf(path, { status: q.status, limit: q.limit }, PARTS_DEFAULTS);

/**
 * Everything the page is given, from the core's answer: the filters its form shows, each part as it is shown, the
 * next page's address while more follow (the same filters, and the cursor this page ended with), the first page's
 * from a page that followed a cursor, how many follow, and the empty page's words. `path` is the page's own address.
 * `session` is what the load knows of the visitor: whether they may decide a part, and what the decision they just
 * made says (part-decision.ts's partDone, of the flash cookie); a caller that gives none reads, and decides nothing.
 */
export function partsPage(v: PartsResult, q: PartsQuery, path: string, session: { canReview: boolean; done: string | null } = { canReview: false, done: null }) {
	const parts = v.parts.map(partRow);
	return {
		// SMD-4446 PR 3d-2: whether this session is offered a decision (its whoami named review_settled_part), what a
		// decision just made says, once, and the page's own place as its address carries it, the cursor too: a
		// decision's form posts to `?/<action>&<here>`, so the page after a refusal lists the rows the visitor was
		// deciding among, and the redirect after a decision lands on them.
		canReview: session.canReview,
		done: session.done,
		here: addressOf('', { status: q.status, limit: q.limit, after: q.after }, PARTS_DEFAULTS).slice(1),
		// The filters alone, not the address's cursor: it decides whether `first` is given, `next` holds the core's, both
		// are made here, and the page reads it nowhere (review pass 2: it rode every later page's data a second time).
		q: { status: q.status, limit: q.limit },
		parts,
		next: v.cursor ? addressOf(path, { status: q.status, limit: q.limit, after: v.cursor }, PARTS_DEFAULTS) : null,
		first: q.after ? firstPageOf(q, path) : null,
		remaining: v.remaining,
		empty: parts.length === 0 ? emptyWords(q) : null,
	};
}
