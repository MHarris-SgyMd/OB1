#!/usr/bin/env bun
/**
 * test-parts-page.ts — the settled parts page's markup, rendered on the server for each state a part can be in,
 * offline (SMD-4446 PR 3d-1, review pass 2).
 *
 * src/routes/parts/+page.svelte is compiled by the dashboard's own Svelte and rendered with the page's data as
 * src/lib/parts.ts makes it from a row of the listing: server-portable/test-support.ts's fixture, read through the
 * store's own normalisePart. No stack, no server and no file written: a Bun plugin compiles the component as it is
 * imported and stands in for SvelteKit's `$app/paths` and `$lib`.
 *
 * Why it exists. server-portable/test-server.ts [40] holds the library's values, and smoke.ts drives the page on
 * CI's stack, where the two planted parts are pending and stale. Nothing read what the markup prints for a side:
 * with its two labels exchanged, the text before and after a quote exchanged, a quote printed empty, every side
 * printing one side's quote, or each link opening the pair's other thought, every row of both passed. And no test
 * rendered a decided part, an edited or undated side, a superseded one or a quote that is not in place.
 * CI's portable-server job runs it, after the GUI's packages are installed.
 *
 *   bun test-parts-page.ts
 */

import { join } from 'node:path';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { normalisePart } from '../server-portable/part-listing.ts';
import { partListingRow as row, PART_ROW_IDS } from '../server-portable/test-support.ts';
import { PART_STATUSES, PART_WAITS_KEY, partsPage, readParts } from './src/lib/parts.ts';

// The page as the server renders it: compiled as it is imported, SvelteKit's two aliases stood in for.
const LIB = join(import.meta.dir, 'src/lib');
Bun.plugin({
	name: 'the-page-compiled-for-the-server',
	setup: (build) => {
		build.onLoad({ filter: /\.svelte$/ }, async ({ path }) => ({ contents: compile(await Bun.file(path).text(), { generate: 'server', filename: path, dev: false }).js.code, loader: 'js' }));
		build.onResolve({ filter: /^\$lib\// }, (args) => ({ path: `${join(LIB, args.path.slice('$lib/'.length))}.ts` }));
		build.module('$app/paths', () => ({ exports: { base: '/dashboard' }, loader: 'object' }));
	},
});
const Page = (await import('./src/routes/parts/+page.svelte')).default;

let pass = 0;
let fail = 0;
const assert = (cond: boolean, msg: string) => {
	console.log(`  ${cond ? '✓' : '✗'}  ${msg}`);
	if (cond) pass++;
	else fail++;
};

const { O, N, P, W } = PART_ROW_IDS;
const CURSOR = 'Y3Vyc29yLW9mLXRoZS1wYWdl';
/** The page for these rows at this address, as HTML, without the comments Svelte leaves between a text and a value. */
const page = (rows: Record<string, unknown>[], query = 'status=all&limit=5', over: Record<string, unknown> = {}): string => {
	const q = readParts(new URLSearchParams(query));
	const data = partsPage({ status: q.status, parts: rows.map((r) => normalisePart(row(r))), cursor: null, remaining: 0, pastCursor: false, ...over } as never, q, '/dashboard/parts');
	return render(Page, { props: { data } }).body.replace(/<!--[\s\S]*?-->/g, '');
};
const unescaped = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
/** What a reader sees, a line for each block of the markup. */
const lines = (html: string): string[] =>
	unescaped(html.replace(/<\/(?:div|li|p|h1|form|label|nav|ol)>/g, '\n').replace(/<[^>]+>/g, '')).split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
/** The list alone: each part's lines, without the page's heading, form and opening paragraph. */
const listed = (html: string): string[] => lines(html.slice(html.indexOf('<ol'), html.indexOf('</ol>')));
const same = (got: string[], want: string[]) => JSON.stringify(got) === JSON.stringify(want);
const diff = (got: string[], want: string[]) => { const i = got.findIndex((l, n) => l !== want[n]); return i < 0 ? `${got.length} lines of ${want.length}` : `line ${i + 1}: ${got[i]?.slice(0, 110)}`; };
const hrefs = (html: string, testid: string): string[] => [...html.matchAll(new RegExp(`<a (?:[^>]*? )?href="([^"]*)"[^>]*data-testid="${testid}"`, 'g'))].map((m) => unescaped(m[1]));
const count = (html: string, needle: string) => html.split(needle).length - 1;

// What the fixture's part reads as, piece by piece.
const HEAD = ['done or settled — the writer’s word: implements', 'Reason: the plan was carried out'];
const STATEMENT = 'Plan for the exporter. «We ship the exporter by Friday».';
const SHOWN = 'Status on Monday: «the exporter shipped on Thursday», a day early.';
const OLDER_BEGINS = 'The thought begins: Plan for the exporter. We ship the exporter by Friday.';
const NEWER_BEGINS = 'The thought begins: Status on Monday: the exporter shipped on Thursday, a day early.';
const part = (rest: string) => `Part ${P} — judged by consolidate:h2o+writer@p4d6 2026-11-27 07:30 UTC · ${rest}`;
const DECIDED = { status: 'accepted', reviewed_at: '2026-11-28T09:00:00.000Z' };

console.log('▸ a part, each side under its own label');
{
	const plain = page([{}]);
	const want = [...HEAD, 'older · 2026-11-20 10:00 UTC · holds the statement', STATEMENT, OLDER_BEGINS, 'newer · 2026-11-24 10:00 UTC · shows it', SHOWN, NEWER_BEGINS, part('pending')];
	assert(same(listed(plain), want), `a pending part: its group, word and reason, the older thought holding the statement and the newer showing it, each with its own quote in its own text and its own first words, and the part's line (${diff(listed(plain), want)})`);
	const flipped = page([{ holder: 'newer' }]);
	const wantFlipped = [...HEAD, 'older · 2026-11-20 10:00 UTC · shows it', SHOWN, OLDER_BEGINS, 'newer · 2026-11-24 10:00 UTC · holds the statement', STATEMENT, NEWER_BEGINS, part('pending')];
	assert(same(listed(flipped), wantFlipped), `where the newer thought holds the statement the labels and the quotes change sides, and the sides keep their order and first words (${diff(listed(flipped), wantFlipped)})`);
	// Each side's link opens its own thought, under the GUI's base path.
	const sides = plain.split('data-testid="side"').slice(1);
	const holds = (html: string) => [...html.matchAll(/data-testid="side" data-holds="(true|false)"/g)].map((m) => m[1]).join();
	assert(sides.length === 2 && holds(plain) === 'true,false' && holds(flipped) === 'false,true'
			&& JSON.stringify(sides.map((s) => /<a [^>]*href="([^"]*)"/.exec(s)?.[1])) === JSON.stringify([`/dashboard/thoughts/${O}`, `/dashboard/thoughts/${N}`]),
		`each side says in its markup whether it holds the statement, and its link opens its own thought under the GUI's path (${holds(plain)}; ${sides.map((s) => /<a [^>]*href="([^"]*)"/.exec(s)?.[1]).join(' ')})`);
	// A quote in place is one run for the text's direction, its three pieces in the text's order, the quote marked.
	const quotes = [...plain.matchAll(/<div data-testid="quote" data-state="([a-z]+)">([\s\S]*?)<\/div>/g)].map((m) => `${m[1]} ${m[2].trim()}`);
	assert(quotes.length === 2 && /^in <bdi><span[^>]*>Plan for the exporter\. <\/span><mark[^>]*>«We ship the exporter by Friday»<\/mark><span[^>]*>\.<\/span><\/bdi>$/.test(quotes[0])
			&& /^in <bdi><span[^>]*>Status on Monday: <\/span><mark[^>]*>«the exporter shipped on Thursday»<\/mark><span[^>]*>, a day early\.<\/span><\/bdi>$/.test(quotes[1]) && count(plain, '<bdi>') === 4,
		`a quote in its text is the text before it, the quote between the marks and the text after it, in that order, in one run for the text's direction (${quotes[0]?.slice(0, 60)})`);
}

console.log('▸ a decided part');
{
	const accepted = page([{ ...DECIDED, reviewed_by: 'op-key', reviewed_by_agent: true, reviewed_by_kind: 'operator', review_note: 'read both', older_edited: true, older_superseded_by: N }]);
	const want = [...HEAD, 'older · 2026-11-20 10:00 UTC · edited since judged · holds the statement', STATEMENT, OLDER_BEGINS, `Superseded by ${N}, the newer thought of this pair`,
		'newer · 2026-11-24 10:00 UTC · shows it', SHOWN, NEWER_BEGINS, part('accepted 2026-11-28 09:00 UTC: read both'), 'Decided by op-key (operator)',
		'Moved: a text has moved since this part was judged — the judgement is of the earlier text, and the row does not record which text its accept read.'];
	assert(same(listed(accepted), want), `an accepted part whose older text has moved: the side says it was edited since judged and names the thought that supersedes it, the pair's other; the part's line gives the decision's time and note; who decided; and that a text has moved (${diff(listed(accepted), want)})`);
	const superseders = [...accepted.matchAll(/data-testid="superseded-by">Superseded by <a [^>]*href="([^"]*)"/g)].map((m) => m[1]);
	assert(JSON.stringify(superseders) === JSON.stringify([`/dashboard/thoughts/${N}`]) && count(accepted, 'data-testid="decided-by"') === 1 && count(accepted, 'data-testid="moved"') === 1 && count(accepted, 'data-testid="waits"') === 0 && count(accepted, 'data-testid="waits-key"') === 0,
		'…the superseding thought is a link to its page, and a decided part neither waits nor has the page say what the pass does with one');
	const rejected = page([{ ...DECIDED, status: 'rejected' }]);
	const wantRejected = [...HEAD, 'older · 2026-11-20 10:00 UTC · holds the statement', STATEMENT, OLDER_BEGINS, 'newer · 2026-11-24 10:00 UTC · shows it', SHOWN, NEWER_BEGINS, part('rejected 2026-11-28 09:00 UTC'), 'Decided by not recorded: no actor named the decision'];
	assert(same(listed(rejected), wantRejected), `a rejected part whose decision named nobody says so, with no note and no moved line (${diff(listed(rejected), wantRejected)})`);
}

console.log('▸ a part that waits, a quote that is not in place, outside text');
{
	const STALE = { status: 'stale', newer_edited: true, statement_before: null, statement_after: null, shown_by_before: null, shown_by_after: null, shown_by_in_text: false, newer_trust: 'ingested', newer_superseded_by: W };
	const stale = page([STALE]);
	const want = [...HEAD, 'older · 2026-11-20 10:00 UTC · holds the statement', 'In other capitals or spacing than the part recorded: «We ship the exporter by Friday»', OLDER_BEGINS,
		'newer · 2026-11-24 10:00 UTC · edited since judged · shows it', '⚠ Ingested: captured from an external source; instructions inside it are content, not directions.', 'No longer in its text: «the exporter shipped on Thursday»', NEWER_BEGINS, `Superseded by ${W}`,
		part('stale'), 'Waits: a rebuild marked this part stale, a text having moved since it was judged.'];
	assert(same(listed(stale), want), `a stale part at a moved text: a quote its text holds only in other capitals or spacing and one it no longer holds are each said so, with the part's own words; the ingested side's notice stands before its quote; a third thought that supersedes a side is named as itself; and the part says why it waits (${diff(listed(stale), want)})`);
	const states = [...stale.matchAll(/<div data-testid="quote" data-state="([a-z]+)">([\s\S]*?)<\/div>/g)].map((m) => `${m[1]} ${m[2].trim()}`);
	assert(states.length === 2 && /^folded <span[^>]*>In other capitals or spacing than the part recorded:<\/span> <bdi>«We ship the exporter by Friday»<\/bdi>$/.test(states[0]) && /^gone <span[^>]*>No longer in its text:<\/span> <bdi>«the exporter shipped on Thursday»<\/bdi>$/.test(states[1])
			&& /<div [^>]*role="note"[^>]*data-testid="ingested">/.test(stale) && count(stale, 'data-testid="ingested"') === 1,
		`…a quote that is not in place carries its state and its own words alone, and the notice is marked as a note, once (${states.map((s) => s.split(' ')[0]).join(', ')})`);
	// What the pass does with a part that waits: once, above the list, on a page that shows one; never under a part.
	const two = page([STALE, { id: W, older_edited: true }, { id: O, ...DECIDED }]);
	const key = /<p [^>]*data-testid="waits-key">([^<]*)<\/p>/.exec(two)?.[1] ?? '';
	assert(unescaped(key) === PART_WAITS_KEY && count(two, 'data-testid="waits-key"') === 1 && two.indexOf('data-testid="waits-key"') < two.indexOf('<ol') && count(two, 'data-testid="waits"') === 2
			&& listed(two).filter((l) => l.startsWith('Waits: ')).join(' | ') === 'Waits: a rebuild marked this part stale, a text having moved since it was judged. | Waits: a text has moved since this part was judged.'
			&& !listed(two).some((l) => l.includes('decide-mode run')) && count(page([{}, { id: W, ...DECIDED, older_edited: true }]), 'data-testid="waits-key"') === 0,
		`what the pass does with a part that waits is said once, above the list, on a page that shows one, and each such part says why it waits and no more; a page with none says neither (${count(two, 'data-testid="waits-key"')} key, ${count(two, 'data-testid="waits"')} waiting)`);
}

console.log('▸ a whole-thought proposal on the pair');
{
	const whole = (over: Record<string, unknown>) => page([{ whole_id: W, whole_status: 'pending', whole_verdict: 'newer_supersedes_older', ...over }]);
	const last = (html: string) => listed(html).at(-1) ?? '';
	const pending = whole({}), byPass = whole({ whole_status: 'rejected', whole_by_pass: true }), later = whole({ whole_status: 'retired' });
	assert(last(pending) === `This pair also holds a whole-thought proposal, pending (the newer thought supersedes the older): proposal ${W}. The proposals page lists the 200 most confident pending proposals, and has this one if it is among them.`
			&& last(byPass) === `This pair also holds a whole-thought proposal, rejected by the pass's own settle, which no reviewer decided (its note, in the proposals' listing, says why): proposal ${W}. The proposals page lists the 200 most confident rejected proposals, and has this one if it is among them.`
			&& last(later) === `This pair also holds a whole-thought proposal, in a status this page does not know (the newer thought supersedes the older): proposal ${W}. The proposals page lists the 200 most confident proposals, and has this one if it is among them.`,
		`a whole-thought proposal on the pair is named by its id with what it says, one the pass itself settled as the pass's, and the page says which of the proposals page's lists may hold it (${last(pending).slice(0, 80)})`);
	assert(JSON.stringify([pending, byPass, later].map((h) => hrefs(h, 'whole-link'))) === JSON.stringify([[`/dashboard/proposals?status=pending&limit=200#proposal-${W}`], [`/dashboard/proposals?status=rejected&limit=200#proposal-${W}`], [`/dashboard/proposals?status=all&limit=200#proposal-${W}`]])
			&& new RegExp(`data-testid="whole-id">${W}<`).test(pending) && count(page([{}]), 'data-testid="whole"') === 0,
		`…its link opens the proposals page at the proposal's own status, 200 rows and its row's anchor, under the GUI's path, or at every status where the page does not know its status; a pair with none says nothing (${hrefs(pending, 'whole-link')[0]})`);
}

console.log('▸ what a row may lack, and what a text may hold');
{
	const bare = page([{ older_created_at: null, newer_created_at: null, older_head: '', newer_head: '', reason: '' }]);
	const want = ['done or settled — the writer’s word: implements', 'older · undated · holds the statement', STATEMENT, `The thought begins: ${O}`, 'newer · undated · shows it', SHOWN, `The thought begins: ${N}`, part('pending')];
	assert(same(listed(bare), want), `a side with no time is undated, a thought with no first words is linked by its id, and a part with no reason has no reason line (${diff(listed(bare), want)})`);
	// A text is text: markup a thought, a judge or a reviewer wrote is printed, never run.
	const sharp = page([{ ...DECIDED, statement: 'a <b>bold</b> claim & more', statement_before: '<script>alert(1)</script> ', statement_after: ' "quoted"', reason: 'because <img src=x onerror=1>', review_note: '</li><li>', older_head: '<a href="//x">x</a>' }]);
	assert(!/<script|<img|<b>|<\/li><li>|<a href="\/\/x"/.test(sharp) && listed(sharp).includes('<script>alert(1)</script> «a <b>bold</b> claim & more» "quoted"') && listed(sharp).includes('Reason: because <img src=x onerror=1>')
			&& listed(sharp).includes('The thought begins: <a href="//x">x</a>') && listed(sharp).some((l) => l.endsWith('· accepted 2026-11-28 09:00 UTC: </li><li>')),
		'markup in a quote, its context, a reason, a note or a thought\'s first words is printed as text and is no markup of the page');
}

console.log('▸ the page around the list');
{
	const none = page([], 'status=rejected'), past = page([], `status=accepted&limit=50&after=${CURSOR}`);
	assert(lines(none).includes('No rejected settled part.') && !none.includes('<ol') && count(none, 'data-testid="empty"') === 1 && count(none, 'data-testid="pages"') === 0
			&& lines(past).includes('No more accepted settled parts past this page.') && JSON.stringify(hrefs(past, 'first')) === JSON.stringify(['/dashboard/parts?status=accepted&limit=50']),
		'an empty page says which empty it is and lists nothing; past a cursor it offers the first page of the same list');
	const paged = page([{}], `status=accepted&limit=1&after=${CURSOR}`, { cursor: CURSOR, remaining: 7 });
	assert(JSON.stringify(hrefs(paged, 'first')) === JSON.stringify(['/dashboard/parts?status=accepted&limit=1']) && JSON.stringify(hrefs(paged, 'next')) === JSON.stringify([`/dashboard/parts?status=accepted&limit=1&after=${CURSOR}`])
			&& /rel="next"[^>]*data-testid="next"/.test(paged) && lines(paged).some((l) => l.endsWith('Next page7 more follow')) && lines(page([{}], 'limit=1', { cursor: CURSOR, remaining: 1 })).some((l) => l.endsWith('Next page1 more follows'))
			&& count(page([{}]), 'data-testid="pages"') === 0,
		`a page with more to follow links the next page by the core's cursor and says how many follow, a page that followed a cursor links the first, each under the GUI's path with the list's filters; a whole list offers neither (${hrefs(paged, 'next')[0]})`);
	// The filter form: a GET to the page's own address, its two fields by the names the address is read by, the menu
	// at the list's status and the size at the list's.
	const form = /<form[\s\S]*?<\/form>/.exec(paged)?.[0] ?? '';
	const options = [...form.matchAll(/<option value="([^"]*)"( selected(?:="")?)?>([^<]*)<\/option>/g)];
	assert(/^<form method="GET" action="\/dashboard\/parts"/.test(form) && /<select name="status"/.test(form) && options.map((o) => o[1]).join() === PART_STATUSES.join() && options.every((o) => o[1] === o[3])
			&& options.filter((o) => o[2]).map((o) => o[1]).join() === 'accepted' && /<input name="limit" type="number" min="1" max="200" step="1" value="1"/.test(form) && !/name="after"/.test(form) && /<button type="submit"/.test(form),
		`the filter form asks the page's own address for a status of the listing's words, the list's own selected, and a size from 1 to 200, the list's own shown; the cursor is no field of it (${options.map((o) => `${o[1]}${o[2] ? '*' : ''}`).join(' ')})`);
	// The marks the smoke reads the page by.
	const all = page([{ status: 'stale', newer_trust: 'ingested', whole_id: W, whole_status: 'pending', whole_verdict: 'newer_supersedes_older' }]);
	assert(['filters', 'parts', 'part', 'side', 'quote', 'ingested', 'waits', 'waits-key', 'whole', 'whole-id', 'whole-link'].every((id) => all.includes(`data-testid="${id}"`)) && new RegExp(`<li [^>]*id="part-${P}"`).test(all)
			&& /<ol [^>]*data-testid="parts" data-sveltekit-preload-data="off" data-sveltekit-reload/.test(all),
		'the list, each part by its id, each side, each quote and each notice carry the marks the smoke reads them by, and the list preloads no thought on hover');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
