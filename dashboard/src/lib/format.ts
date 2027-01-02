// How the pages write the REST core's values: shared by the server and the
// browser, so nothing here may read the session or the environment. A text
// another wrote is cleaned by the listing's own cleaner (server-portable's
// one-line.ts, which imports nothing, so the image's dashboard-build stage
// copies that file alone; SMD-4614).

import { cleanForDisplay, cutByCodePoint, LINE_BREAK, oneLine as listingLine, UNSHOWN } from '../../../server-portable/one-line.ts';

import type { ThoughtWindow } from '../../../server-portable/store.ts';
import { windowMark } from '../../../server-portable/window-words.ts';

/**
 * An ISO instant as `2026-10-22 14:03 UTC`, or a dash for none. In UTC and
 * labelled, so the server's render and the browser's agree: a locale format
 * rendered in the container's zone and re-rendered in the visitor's showed
 * two times for one instant (review pass 1).
 */
export function when(iso: string | null | undefined): string {
	if (!iso) return '—';
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	const s = d.toISOString();
	// A year outside 0000–9999 is written `+010000-…`, which the cut below would garble: shown as given (review pass 2).
	return /^\d{4}-/.test(s) ? `${s.slice(0, 16).replace('T', ' ')} UTC` : iso;
}

/**
 * What a thought's valid window says, for a list's line or a page (SMD-5728): `expired`, `valid until` or `valid from`
 * and when, by the rule the tools mark by; that it was not read, for a null; and null for an open window, which says
 * nothing, as for a value that carries none.
 */
export function windowWords(w: ThoughtWindow | null | undefined): string | null {
	if (w === undefined) return null;
	if (w === null) return 'valid window not read';
	const m = windowMark(w);
	return m ? `${m.word} ${when(m.at)}${m.until ? `, until ${when(m.until)}` : ''}` : null;
}

/** A count map's largest entries, largest first, ties by name. */
export function top(counts: Record<string, number> | null | undefined, n = 8): [string, number][] {
	return Object.entries(counts ?? {})
		.sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
		.slice(0, n);
}

/**
 * Text any key or a model wrote — a judge's reason, a review note, a logged
 * query, a change's text — on one line, as the listing's reply prints it
 * (one-line.ts's oneLine): every line break a space (NEL and the line and
 * paragraph separators among them), the C0 and C1 controls, the
 * bidirectional controls and the characters no reply quotes (one-line.ts's
 * HIDDEN: zero-width, private-use and tag characters, a joiner outside emoji
 * or a joining script's word, SMD-5257; a variation selector that chooses
 * nothing, SMD-5789) dropped, white space collapsed; then cut as a first
 * line is (SMD-2280 PR 2b). SMD-4614: it folded white space alone, so a text
 * holding U+202E laid out the rest of its line right to left, and an ESC
 * sequence or a NEL stood in it. The Settled parts page cuts its texts here too.
 */
export function oneLine(text: string | null | undefined, max = 200): string {
	return cut(listingLine(text ?? ''), max);
}

/** A metadata word any write key writes (a type, a trust), as a list shows it: cut as a first line is, or null when not a string. */
export function shortWord(v: unknown): string | null {
	return typeof v === 'string' ? firstLine(v, 40) : null;
}

/**
 * A thought's first line, cut at `max` code points, for a list. Its lines are
 * split where the listing's cleaner breaks one (one-line.ts's LINE_BREAK), and
 * the characters that cleaner drops are dropped (HIDDEN's among them since
 * SMD-5257, a joiner read in its line), before the first line that
 * holds anything but white space is taken (SMD-4614: a line ended at LF alone,
 * and kept every control, so a thought opening on U+202E or an ESC sequence
 * printed it on the thoughts, search and proposals pages).
 */
export function firstLine(text: string, max = 160): string {
	const lines = cleanForDisplay(text.split(LINE_BREAK).join('\n')).replace(UNSHOWN, '');
	return cut(lines.trimStart().split('\n', 1)[0] ?? '', max);
}

/**
 * A line cut at `max` code points, an ellipsis the last of them, so a character
 * of two UTF-16 units is kept or dropped whole: half an emoji is U+FFFD on the
 * page (SMD-2280 PR 2a review pass 2). A cut can still part a cluster of
 * several code points, as every cut in this repository can. By the listing's
 * own cut (one-line.ts's cutByCodePoint), which it counted out itself until
 * SMD-4787.
 */
function cut(line: string, max: number): string {
	return cutByCodePoint(line, max) === line ? line : `${cutByCodePoint(line, max - 1)}…`;
}
