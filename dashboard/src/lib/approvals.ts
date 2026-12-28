// The approvals page (SMD-5658 PR 2b), pure: what its address means, what it asks of the core, everything it is
// given to render, what an approve or a withdraw form posts, and what each outcome and refusal says. The page's server
// file makes the calls; test-approvals-page.ts holds this module by value and renders the page from it.
//
// What it is for. The agent runner takes a ticket only on an approval in the stable brain, made by an operator-kind key
// (SMD-5000), and the maintainer's clients hold agent-kind keys. Before this page an approval was a terminal command
// (scripts/agent-runner/approve.ts, SMD-5658 PR 1). The page reads one ticket's approvals with `include_text` (PR 2a,
// REST alone), shows the copy's title and description as board-sync copied them, every character that the hash covers
// and a reader cannot see marked, and approves with the hashes of exactly that text pinned, computed by the server
// from the text it rendered (never from a form field: a browser rewrites a field's line breaks). So the brain approves
// the text this page showed, or refuses.
//
// What it cannot say. The page reads the brain alone: not Linear, whose text the runner hashes at each tick, and not
// the runner's own run records, by which the runner counts only an approval made after its last run on a ticket. It
// says both, and the copy's Linear time, so the operator compares it with the ticket in Linear.

import { oneLine } from '../../../server-portable/one-line.ts';
import type { Approval, ApprovalCopy, ApprovalsRead, ApproveTicketResult, CopyProblemOf, WithdrawTicketApprovalResult } from './types';

/** A ticket key as approve.ts and 115's ob1_work_claim_issue take one: a team key of letters and digits, a hyphen, a number. */
export const TICKET_KEY = /^[A-Za-z][A-Za-z0-9]{1,15}-[1-9][0-9]{0,9}$/;
/** 174's bounds on an approval's policy and reasons, in characters as Postgres counts them (code points). */
export const POLICY_MAX = 100;
export const REASONS_MAX = 1000;
/** The policy an approval from this page is given unless one is typed: approve.ts's default. */
export const DEFAULT_POLICY = 'maintainer';
/** sha256 as the core takes a pin: 64 hexadecimal digits. */
const HEX64 = /^[0-9a-f]{64}$/;

/** What the page's address asks: one ticket (`ticket`), or the listing of every open approval, paged by `before`. */
export type ApprovalsQuery = { ticket: string | null; before: number | null; bad: string | null };

/**
 * The address read: `ticket`, a key, trimmed and upper-cased as the core reads one; `before`, the listing's cursor,
 * a whole number, and only without a ticket. A value the page cannot use is said (`bad`), and nothing is asked of the
 * core for it, so a mistyped key gets the page's words, not the brain's refusal as an error page.
 */
export function readApprovals(params: URLSearchParams): ApprovalsQuery {
	const raw = (params.get('ticket') ?? '').trim();
	const cursor = (params.get('before') ?? '').trim();
	if (raw) {
		if (!TICKET_KEY.test(raw)) return { ticket: null, before: null, bad: 'That is not a ticket key: a team key of letters and digits, a hyphen and a number, such as SMD-5658.' };
		return { ticket: raw.toUpperCase(), before: null, bad: null };
	}
	// At most 15 digits, so the number is the one the address gave (review pass 1: 16 passed 2^53, and Number() rounded).
	if (cursor && !/^[1-9][0-9]{0,14}$/.test(cursor)) return { ticket: null, before: null, bad: 'That page link is not one the brain reads. Start the list again from its first page.' };
	return { ticket: null, before: cursor ? Number(cursor) : null, bad: null };
}

/** What the load asks of the core: one ticket's read with its copy's text, or a page of the listing. */
export const approvalsInput = (q: ApprovalsQuery): { ticket: string; include_text: true } | { before_seq?: number } =>
	q.ticket ? { ticket: q.ticket, include_text: true } : q.before !== null ? { before_seq: q.before } : {};

/** A ticket's own address on the page. */
export const ticketHref = (base: string, ticket: string) => `${base}?ticket=${encodeURIComponent(ticket)}`;

// ── The text as the hash covers it ─────────────────────────────────────────────────────────────────────────────
// The copy's text is hashed whole, every code point. A code point a reader cannot see is shown in its place as
// <U+XXXX>, so the person approving sees what is approved. The set is the agent runner's own (scripts/agent-runner/
// select.ts HIDDEN_TEXT, which approve.ts and the dry run show the same way): controls, format characters (bidi among
// them), line and paragraph separators, default-ignorable ones (zero-width spaces, variation selectors, fillers, tag
// characters), private-use and unassigned ones, and U+2800, the braille blank. The GUI's build cannot import the
// runner's file, so the set is written here, and test-approvals-page.ts holds it to the runner's over every code
// point (review pass 1: it missed the default-ignorable ones and U+2800, so text hidden in variation selectors showed
// as nothing).
//
// Four are shown as themselves: a newline and a tab, which a reader sees as such, and the two that make one emoji of
// several (review pass 1: every emoji with a joiner said the text held a hidden character): a zero-width joiner
// between two parts of an emoji (a pictograph, or one with its skin-tone modifier or its presentation selector,
// joined to a pictograph), and a single U+FE0F right after a pictograph. A carriage return is marked: it is hashed
// and shows as nothing.
const HIDDEN = new RegExp(String.raw`[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}` + String.fromCodePoint(0x2800) + ']', 'u');
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const SKIN_TONE = /[\u{1F3FB}-\u{1F3FF}]/u;
const codePoint = (c: string) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`;

/**
 * A text with each hidden code point marked, and how many were. One pass over its code points, each looking at the
 * one before and the one after alone (review pass 1: a joiner copied the whole text before it, and a description of
 * 40,000 joined emoji held the GUI's server for 48 seconds).
 */
export function shownText(text: string): { text: string; hidden: number } {
	const points = Array.from(text);
	/** The code point at `i` ends a part of an emoji: a pictograph, its skin-tone modifier, or its U+FE0F. */
	const endsEmojiPart = (i: number): boolean =>
		i >= 0 && (PICTOGRAPH.test(points[i]) || SKIN_TONE.test(points[i]) || (points[i] === '\uFE0F' && i > 0 && PICTOGRAPH.test(points[i - 1])));
	let hidden = 0;
	let out = '';
	for (let i = 0; i < points.length; i++) {
		const c = points[i];
		const shown =
			c === '\n' || c === '\t' || !HIDDEN.test(c)
			|| (c === '\uFE0F' && i > 0 && PICTOGRAPH.test(points[i - 1]))
			|| (c === '\u200D' && endsEmojiPart(i - 1) && i + 1 < points.length && PICTOGRAPH.test(points[i + 1]));
		if (shown) out += c;
		else {
			hidden++;
			out += codePoint(c);
		}
	}
	return { text: out, hidden };
}

// ── What the page renders ───────────────────────────────────────────────────────────────────────────────────────

/** One approval as a line of the page. Every text another key gave (a name, a policy, reasons) is on one line, cleaned. */
export type ApprovalLine = {
	id: string;
	ticket: string;
	href: string;
	/** Who decided, and as what: the decider's name with its kind, and whether the operator named it a decider. */
	decider: string;
	approvedAt: string;
	policy: string | null;
	reasons: string | null;
	/** open and live, open and not live, or closed. */
	state: 'live' | 'not-live' | 'closed';
	/** What the brain says of it now, in words. */
	stateWords: string;
};

/** The copy, as the ticket's read shows it: its text marked, its two times, and the pins the server computed. */
export type CopyView =
	| { ok: true; title: string; description: string | null; hidden: number; copiedAt: string; linearUpdatedAt: string | null; titleSha256: string; descriptionSha256: string }
	| { ok: false; words: string };

export type ApprovalsView =
	| { kind: 'list'; rows: ApprovalLine[]; next: string | null; first: string | null; later: boolean; cut: boolean }
	| { kind: 'ticket'; ticket: string; copy: CopyView; history: ApprovalLine[]; closedMore: number; open: number }
	| { kind: 'bad'; words: string };

export type ApprovalsData = {
	view: ApprovalsView;
	/** The session's whoami named approve_ticket, withdraw_ticket_approval: what the page offers by. The core still decides. */
	canApprove: boolean;
	canWithdraw: boolean;
	/** What a decision that landed did, from the flash, in the page's words. */
	done: string | null;
	/** What the page says of reasons left blank (REASONS_NOTE). */
	reasonsNote: string;
};

/** The copy's words for why there is none, by 174's problem code. */
const COPY_PROBLEM: Record<string, string> = {
	no_copy: 'The brain holds no copy of this ticket’s text: board-sync has not copied it yet, or it is on a board board-sync does not read. A ticket is approved only once it has a copy.',
	media_type: 'The brain’s copy of this ticket is not the issue’s JSON, so no approval can read it. Board-sync’s next copy of the ticket replaces it.',
	not_json: 'The brain’s copy of this ticket is not JSON, so no approval can read it. Board-sync’s next copy of the ticket replaces it.',
	shape: 'The brain’s copy of this ticket holds no title, or a description that is neither text nor empty, so no approval can read it. Board-sync’s next copy replaces it.',
};

/** Each reason the brain gives for an open approval that is not live, in words. */
const NOT_LIVE: Record<string, string> = {
	not_a_decider: 'its key is no decider now',
	no_active_key: 'its agent holds no key that is not revoked',
	untrusted_text: 'its text is not trusted, and its decider is not of operator kind',
	no_operator_record: 'no operator key recorded where its text came from',
	decider_recorded_text: 'its decider’s own agent recorded its text',
	cited_ticket_breaks_rule: 'a ticket its text cites breaks the agent decider’s rule',
};

function lineOf(a: Approval, base: string): ApprovalLine {
	// Its kind, and whether the operator named it a decider (review pass 1: "a declared decider" hid the kind).
	const kind = `${a.decider.kind === null ? 'of no kind' : oneLine(a.decider.kind)}${a.decider.declared ? ', a declared decider' : ''}`;
	const decider = `${oneLine(a.decider.name)} (${kind})`;
	const state: ApprovalLine['state'] = a.closedAt ? 'closed' : a.live === false ? 'not-live' : 'live';
	const stateWords =
		a.closedAt
			? `closed ${a.closedAt}, ${a.closeReason === 'withdrawn' ? `withdrawn${a.withdrawnBy ? ` by ${oneLine(a.withdrawnBy.name)}` : ''}` : 'replaced by a later approval'}`
			: a.live === false
				? `open, not live: ${(a.notLive ?? []).map((r) => NOT_LIVE[r] ?? oneLine(r)).join('; ') || 'the brain gives no reason'}`
				: `open and live in the brain${a.matchesCopy === false ? ', but the brain’s copy has changed since: this approval is of an older text, which the runner no longer finds in Linear' : ''}${a.decider.kind === 'operator' ? '' : '; the runner counts an operator key’s approval alone until SMD-5002, so not this one'}`;
	return {
		id: a.id,
		ticket: a.ticket,
		href: ticketHref(base, a.ticket),
		decider,
		approvedAt: a.approvedAt,
		policy: a.policy === null ? null : oneLine(a.policy),
		reasons: a.reasons === null ? null : oneLine(a.reasons),
		state,
		stateWords,
	};
}

/**
 * What the page renders, from the core's answer and the session's two facts. `pins` are the hashes the server
 * computed from the copy's text as it received it; the page carries them in the approve form only where they are the
 * copy's own hashes, and otherwise offers nothing to approve.
 */
export function approvalsPage(
	read: ApprovalsRead | null,
	q: ApprovalsQuery,
	base: string,
	session: { canApprove: boolean; canWithdraw: boolean; done: string | null },
	pins: { titleSha256: string; descriptionSha256: string } | null,
): ApprovalsData {
	const common = { canApprove: session.canApprove, canWithdraw: session.canWithdraw, done: session.done, reasonsNote: REASONS_NOTE };
	if (q.bad || !read) return { ...common, view: { kind: 'bad', words: q.bad ?? 'Nothing was read.' } };
	if (read.ticket === null) {
		const rows = read.approvals.map((a) => lineOf(a, base));
		return {
			...common,
			// `later`: a page past the first, whose emptiness says nothing of the first's (review pass 2). `cut`: the core
			// said more follow and gave no cursor, so the page says so rather than end as if the list were whole.
			view: { kind: 'list', rows, next: read.truncated && read.nextBeforeSeq !== null ? `${base}?before=${read.nextBeforeSeq}` : null, first: q.before !== null ? base : null, later: q.before !== null, cut: read.truncated && read.nextBeforeSeq === null },
		};
	}
	const history = read.approvals.map((a) => lineOf(a, base));
	return {
		...common,
		view: {
			kind: 'ticket',
			ticket: read.ticket,
			copy: copyView(read.copy, pins),
			history,
			closedMore: read.closedMore,
			open: read.approvals.filter((a) => a.closedAt === null).length,
		},
	};
}

function copyView(copy: ApprovalCopy | CopyProblemOf, pins: { titleSha256: string; descriptionSha256: string } | null): CopyView {
	if ('problem' in copy) return { ok: false, words: COPY_PROBLEM[copy.problemCode] ?? 'The brain holds no readable copy of this ticket’s text.' };
	// A copy read without its text, or pins that are not the copy's own: nothing is offered to approve.
	if (copy.title === undefined || !pins || pins.titleSha256 !== copy.titleSha256 || pins.descriptionSha256 !== copy.descriptionSha256)
		return { ok: false, words: 'The brain’s answer did not carry the copy’s text as it hashed it, so this page offers nothing to approve. The dashboard log has the reason.' };
	const title = shownText(copy.title);
	// An empty description is shown as none (review pass 2): both hash as the empty string, and an empty box said nothing.
	const description = copy.description ? shownText(copy.description) : null;
	return {
		ok: true,
		title: title.text,
		description: description?.text ?? null,
		hidden: title.hidden + (description?.hidden ?? 0),
		copiedAt: copy.copiedAt,
		linearUpdatedAt: copy.linearUpdatedAt,
		titleSha256: copy.titleSha256,
		descriptionSha256: copy.descriptionSha256,
	};
}

// ── The forms ───────────────────────────────────────────────────────────────────────────────────────────────────

/** What the page says of reasons left blank, which defaultReasons fills: approve.ts's way, the time to the second. */
export const REASONS_NOTE = 'Left blank, the reasons are “Approved in the operator GUI at” the time to the second, so approving again replaces the approval with a new time, which a ticket the runner has run needs.';
export const defaultReasons = (now: Date) => `Approved in the operator GUI at ${now.toISOString().replace(/\.\d{3}Z$/, 'Z')}`;

const codePoints = (s: string) => [...s].length;

/** What a refused form hands the page back: the ticket, what was typed, and the words. */
export type ApprovalRefused = { ticket: string; policy: string; reasons: string; error: string };
export const approvalRefused = (r: Partial<ApprovalRefused> & { error: string }): ApprovalRefused =>
	({ ticket: r.ticket ?? '', policy: r.policy ?? '', reasons: r.reasons ?? '', error: r.error });

/**
 * An approve form as posted: the ticket, the two pins the page carried, and the policy and reasons typed (a blank one
 * given its default). Refused here, before any call: a ticket that is no key, a pin that is not sha256, a policy or
 * reasons past 174's bound.
 */
export function approveFormOf(get: (name: string) => string, now: Date):
	| { ok: true; input: { ticket: string; policy: string; reasons: string; title_sha256: string; description_sha256: string }; typed: { policy: string; reasons: string } }
	| { ok: false; ticket: string; typed: { policy: string; reasons: string }; error: string } {
	const ticket = get('ticket').trim().toUpperCase();
	// A browser posts a textarea's line breaks as CR LF; each is one break, as writes.ts's typed() reads a field (review
	// pass 2: the field's maxlength counts a break as one, so reasons typed to its limit with breaks were refused).
	const typed = { policy: get('policy'), reasons: get('reasons').replace(/\r\n?/g, '\n') };
	const policy = typed.policy.trim() || DEFAULT_POLICY;
	const reasons = typed.reasons.trim() || defaultReasons(now);
	const title = get('title_sha256');
	const description = get('description_sha256');
	if (!TICKET_KEY.test(ticket)) return { ok: false, ticket, typed, error: 'The form named no ticket key, so nothing was approved. Open the ticket again from the list.' };
	if (!HEX64.test(title) || !HEX64.test(description)) return { ok: false, ticket, typed, error: 'The form carried no hashes of the text it showed, so nothing was approved. Open the ticket again and approve from its page.' };
	if (codePoints(policy) > POLICY_MAX) return { ok: false, ticket, typed, error: `A policy is at most ${POLICY_MAX} characters; this one is ${codePoints(policy)}. Nothing was approved.` };
	if (codePoints(reasons) > REASONS_MAX) return { ok: false, ticket, typed, error: `Reasons are at most ${REASONS_MAX.toLocaleString('en-US')} characters; these are ${codePoints(reasons).toLocaleString('en-US')}. Nothing was approved.` };
	return { ok: true, input: { ticket, policy, reasons, title_sha256: title, description_sha256: description }, typed };
}

/** A withdraw form as posted: the ticket. */
export function withdrawFormOf(get: (name: string) => string): { ok: true; ticket: string } | { ok: false; ticket: string; error: string } {
	const ticket = get('ticket').trim().toUpperCase();
	return TICKET_KEY.test(ticket) ? { ok: true, ticket } : { ok: false, ticket, error: 'The form named no ticket key, so nothing was withdrawn. Open the ticket again from the list.' };
}

// ── What a decision that landed says, through its flash ────────────────────────────────────────────────────────

/** The flash a decision sets for the page after its redirect: `approve.<approved|unchanged>.<ticket>`, `withdraw.<count>.<ticket>`. */
export const approveFlash = (outcome: ApproveTicketResult['outcome'], ticket: string) => `approve.${outcome}.${ticket}`;
export const withdrawFlash = (answer: WithdrawTicketApprovalResult, ticket: string) => `withdraw.${answer.outcome === 'withdrawn' ? answer.withdrawn.length : 0}.${ticket}`;

/** A flash's words; null for one this page did not set. Only a ticket key is said back, never another text. */
export function approvalDone(flash: string): string | null {
	const m = /^(approve)\.(approved|unchanged)\.([A-Z][A-Z0-9]{1,15}-[1-9][0-9]{0,9})$|^(withdraw)\.(\d{1,4})\.([A-Z][A-Z0-9]{1,15}-[1-9][0-9]{0,9})$/.exec(flash);
	if (!m) return null;
	if (m[1]) {
		return m[2] === 'approved'
			? `Approved ${m[3]}: the text shown below, as board-sync copied it. The runner counts it while it is live and the ticket’s text in Linear still hashes the same, if its key is of operator kind (until SMD-5002) and not the runner’s own; and only if it was made after the runner’s last run on the ticket ended, past a margin for the clocks. While that run’s draft PR is open, no approval counts.`
			: `${m[3]} was already approved with this text, policy and reasons by this key: nothing was written, and the approval keeps its first time. To approve it again with a new time, give other reasons, or leave them blank.`;
	}
	const n = Number(m[5]);
	return n === 0 ? `Nothing to withdraw on ${m[6]}: this key holds no open approval of it, and an operator key none of anyone’s.` : `Withdrew ${n} approval${n === 1 ? '' : 's'} of ${m[6]}. Each stays in the ticket’s history below.`;
}

// ── What a refusal says ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * An approve or a withdraw the core refused, in words that say what to do: by its code and the facts it carries,
 * none of which quote a text another wrote but the key's kind and the ticket key. Null for a code with no words here,
 * which the server file says by its status.
 */
export function approvalRefusal(code: string | undefined, facts: Record<string, unknown>, ticket: string): string | null {
	switch (code) {
		case 'APPROVAL_TEXT_DIFFERS':
			return `Board-sync copied another text of ${ticket} since this page read it, so nothing was approved. The page below shows the copy as it is now: read it, then approve.`;
		case 'APPROVAL_NO_BOARD_COPY':
			return COPY_PROBLEM[String(facts.problem)] ?? 'The brain holds no readable copy of this ticket’s text, so nothing was approved.';
		case 'REFUSED_NOT_A_DECIDER': {
			const kind = typeof facts.kind === 'string' && /^[a-z_]{1,20}$/.test(facts.kind) ? facts.kind : null;
			return `This session’s key ${kind ? `is of ${kind} kind and ` : 'is of no kind and '}is not a decider, so nothing was approved. The brain takes an approval from an operator-kind key, or one the operator named a decider: sign in with the operator key (deploy/operator-key.ts makes one; on a stack configured with the authorization server, key sign-in is at the break-glass port).`;
		}
		case 'REFUSED_NO_ACTIVE_KEY':
			return 'This session’s agent holds no key that is not revoked, so its approval would not be live, and nothing was approved.';
		case 'REFUSED_UNTRUSTED_TEXT':
			return 'This ticket’s text is not trusted, and only an operator key approves such a text, so nothing was approved. Sign in with the operator key, or ask the operator to vouch for the text.';
		case 'REFUSED_AGENT_DECIDER_RULE':
			return 'This session’s key is a decider not of operator kind, and this text breaks the rule such a decider approves by: an operator key must have recorded where it came from, its own agent must not have, and every ticket it cites must pass the same. Nothing was approved; the operator key approves it.';
		case 'APPROVAL_UNATTRIBUTED':
			return facts.retryable === true
				? 'The agent registry is away, and an approval names an agent, never a name, so nothing was written. Try again in a moment.'
				: 'The registry gives this session’s key no agent id, and an approval names an agent, so nothing was written. The operator registers the key.';
		case 'REFUSED_APPROVAL_INPUT':
			return facts.problem === 'policy' ? `A policy is at most ${POLICY_MAX} characters. Nothing was approved.`
				: facts.problem === 'reasons' ? `Reasons are at most ${REASONS_MAX.toLocaleString('en-US')} characters. Nothing was approved.`
				: facts.problem === 'pin' ? 'The hashes the form carried are not sha256, so nothing was approved. Open the ticket again and approve from its page.'
				: 'The brain refused what the form sent. Open the ticket again from the list.';
		default:
			return null;
	}
}
