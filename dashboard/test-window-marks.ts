#!/usr/bin/env bun
/**
 * test-window-marks.ts — what the GUI's pages say of a thought's valid window and of the thought that supersedes it
 * (SMD-5728), offline: the overview, browse, search by meaning and by exact text, and a thought's page. Each page's own
 * load runs over a core stood in for (page-harness.ts), and its data is rendered by the GUI's own Svelte.
 *
 *   bun test-window-marks.ts
 */

import { render } from 'svelte/server';
import { windowWords } from './src/lib/format.ts';
import { core, said, unescaped } from './page-harness.ts';

let pass = 0;
let fail = 0;
const assert = (cond: boolean, msg: string) => {
	console.log(`  ${cond ? '✓' : '✗'}  ${msg}`);
	if (cond) pass++;
	else fail++;
};

const id = (n: number) => `57280000-0000-4000-8000-00000000000${n}`;
const NEWER = id(9);
const window = (over: Record<string, unknown> = {}) => ({ from: '2020-01-01T00:00:00.000Z', until: null, closedBy: null, fromStated: false, untilStated: false, ...over });
/** One thought in each state a page may meet, the words it must carry after its date, and those it must not. */
const STATES: { id: string; line: string; supersededBy: string | null; window?: unknown; valid: string | null }[] = [
	{ id: id(1), line: 'an open window', supersededBy: null, window: window(), valid: null },
	{ id: id(2), line: 'an end that passed', supersededBy: null, window: window({ until: '2021-06-01T00:00:00.000Z', untilStated: true }), valid: 'expired 2021-06-01 00:00 UTC' },
	{ id: id(3), line: 'an end still to come', supersededBy: null, window: window({ until: '9998-01-01T00:00:00.000Z', untilStated: true }), valid: 'valid until 9998-01-01 00:00 UTC' },
	{ id: id(4), line: 'a start still to come', supersededBy: null, window: window({ from: '9998-01-01T00:00:00.000Z', fromStated: true }), valid: 'valid from 9998-01-01 00:00 UTC' },
	{ id: id(8), line: 'a start still to come, superseded first', supersededBy: NEWER, window: window({ from: '9998-01-01T00:00:00.000Z', fromStated: true, until: '9998-01-01T00:00:00.000Z', closedBy: NEWER }), valid: 'valid from 9998-01-01 00:00 UTC, until 9998-01-01 00:00 UTC' },
	{ id: id(5), line: 'a window not read', supersededBy: null, window: null, valid: 'valid window not read' },
	{ id: id(6), line: 'superseded before the pass', supersededBy: NEWER, window: window(), valid: null },
	{ id: id(7), line: 'superseded and closed', supersededBy: NEWER, window: window({ until: '2021-06-01T00:00:00.000Z', closedBy: id(8) }), valid: 'expired 2021-06-01 00:00 UTC' },
];

// ── The words ────────────────────────────────────────────────────────────────────────────────────────────────────
assert(STATES.every((s) => windowWords(s.window as never) === s.valid) && windowWords(undefined) === null,
	`a window in the pages' words: nothing for an open one or a value that carries none, expired, valid until, valid from, and a read that failed said (${JSON.stringify(STATES.map((s) => windowWords(s.window as never)))})`);

// ── The lists ────────────────────────────────────────────────────────────────────────────────────────────────────
type Loaded = { load: (event: never) => Promise<unknown> };
const event = (address: string) => ({
	url: new URL(`http://gui.test${address}`), params: {}, locals: { session: { id: 'session-one' }, sessionCookie: 'ob1_dashboard_session', breakglass: false },
	cookies: { get: () => undefined, delete: () => undefined, set: () => undefined },
}) as never;
const thought = (s: (typeof STATES)[number]) => ({ id: s.id, content: s.line, metadata: { type: 'note', trust: 'agent' }, created_at: '2020-01-01T00:00:00.000Z', supersededBy: s.supersededBy, window: s.window });
const hit = (s: (typeof STATES)[number]) => ({ ...thought(s), similarity: 0.8, matchedNeedles: [], moved: [], movedNotRead: 0, occurrences: 1 });
/** Each listed item's text by its thought: the list item that links to it, its white space folded. */
const items = (html: string): Record<string, string> =>
	Object.fromEntries([...html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].flatMap(([, li]) => {
		const of = /\/dashboard\/thoughts\/([0-9a-f-]{36})"/.exec(li)?.[1];
		return of ? [[of, unescaped(li.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^<>]+>/g, ' ')).replace(/\s+/g, ' ').trim()]] : [];
	}));
/** The page's items say each state's words and no others: superseded exactly where it is, the window's words exactly where it says something. */
const wrong = (html: string): string[] => {
	const shown = items(html);
	return STATES.filter((s) => {
		const text = (shown[s.id] ?? '').replace(s.line, '');
		return !(s.id in shown) || text.includes('· superseded') !== (s.supersededBy !== null) || (s.valid ? !text.includes(`· ${s.valid}`) : /expired|valid /.test(text));
	}).map((s) => `${s.line}: ${shown[s.id] ?? 'not listed'}`);
};
const page = async (route: string, address: string, answer: unknown): Promise<string> => {
	core.asked = [];
	core.answer = answer;
	const { load } = (await import(`./src/routes/${route}+page.server.ts`)) as Loaded;
	const data = await load(event(address));
	const Page = (await import(`./src/routes/${route}+page.svelte`)).default;
	return render(Page, { props: { data } as never }).body;
};
const stats = { total: 7, types: {}, topics: {}, people: {}, oldest: null, newest: null, totalThoughts: 7 };
const LISTS: [string, string, string, string, unknown][] = [
	['the overview', '', '/dashboard/', 'thought_stats, list_thoughts', { ...stats, thoughts: STATES.map(thought), sort: 'newest', cursor: null }],
	['browse', 'thoughts/', '/dashboard/thoughts', 'list_thoughts', { thoughts: STATES.map(thought), sort: 'newest', cursor: null }],
	['search by meaning', 'search/', '/dashboard/search?q=x&mode=meaning', 'search_thoughts', { query: 'x', hits: STATES.map(hit), facts: null, window: null, priority: null }],
	['search by exact text', 'search/', '/dashboard/search?q=x&mode=text', 'search_thoughts_keyword', { query: 'x', offset: 0, total: 7, hits: STATES.map(hit) }],
];
for (const [name, route, address, ops, answer] of LISTS) {
	let bad: string[];
	try { bad = wrong(await page(route, address, answer)); } catch (e) { bad = [`the page threw: ${(e as Error).message.split('\n')[0]}`]; }
	const asked = core.asked.map((a) => a.op).join(', ');
	assert(bad.length === 0 && asked === ops, `${name}: superseded, and expired, valid until, valid from or not read with its time, said on each thought it is true of and on no other (asked ${asked}${bad.length ? `; ${bad.join(' | ')}` : ''})`);
}

// A core from before SMD-5664 sends an exact-text hit no `supersededBy`: the page says nothing of it (review pass 1: every hit read superseded).
const older = await page('search/', '/dashboard/search?q=x&mode=text', { query: 'x', offset: 0, total: 1, hits: [{ ...hit(STATES[0]), supersededBy: undefined, window: undefined }] });
assert(STATES[0].id in items(older) && !/superseded|expired|valid /.test(items(older)[STATES[0].id]), `an exact-text hit from a core that sends neither field is marked with neither (${items(older)[STATES[0].id]})`);

// ── A thought's page ─────────────────────────────────────────────────────────────────────────────────────────────
const shown = async (s: (typeof STATES)[number]): Promise<string> => {
	const { load } = (await import('./src/routes/thoughts/[id]/+page.server.ts')) as Loaded;
	core.answer = { id: s.id, title: s.line, text: s.line, url: 'u', metadata: { created_at: '2020-01-01T00:00:00.000Z', updated_at: '2020-01-01T00:00:00.000Z' }, ...(s.supersededBy ? { supersededBy: s.supersededBy } : {}), ...('window' in s ? { window: s.window } : {}) };
	const data = await load({ ...(event(`/dashboard/thoughts/${s.id}`) as object), params: { id: s.id } } as never);
	return render((await import('./src/routes/thoughts/[id]/+page.svelte')).default, { props: { data } as never }).body;
};
const off: string[] = [];
for (const s of STATES) {
	let html = '';
	try { html = await shown(s); } catch (e) { off.push(`${s.line}: threw ${(e as Error).message.split('\n')[0]}`); continue; }
	const by = said(html, 'superseded-by')?.replace(/\s+/g, ' ').trim() ?? null, valid = said(html, 'valid-window');
	if (by !== (s.supersededBy ? `Superseded by a newer thought: ${NEWER}` : null) || (s.supersededBy !== null && !html.includes(`href="/dashboard/thoughts/${NEWER}"`))
			|| valid !== (s.valid ? `This thought: ${s.valid}.` : null) || ['superseded-by', 'valid-window'].some((mark) => html.indexOf(`data-testid="${mark}"`) > html.indexOf('data-testid="text"'))) off.push(`${s.line}: ${by} / ${valid}`);
}
assert(off.length === 0, `a thought's page names and links the thought that supersedes it and says what its window says, both before its text; an open, current thought's says neither (${off.length ? off.join(' | ') : `${STATES.length} states`})`);

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
