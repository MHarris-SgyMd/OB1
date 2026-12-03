#!/usr/bin/env bun
/**
 * test-parts-page.ts — the settled parts page's markup, rendered on the server for each state a part can be in,
 * offline (SMD-4446 PR 3d-1, review pass 2).
 *
 * src/routes/parts/+page.svelte is compiled by the dashboard's own Svelte and rendered with the page's data as
 * src/lib/parts.ts makes it from a row of the listing: server-portable/test-support.ts's fixture, read through the
 * store's own normalisePart. No stack, no server and no file written: a Bun plugin compiles the component as it is
 * imported, writes SvelteKit's `$lib` as the library's own path in what it loads, and stands in for `$app/paths` and
 * for the reader the page's server load calls the core through. So the load itself runs here too.
 *
 * It needs no generated file. Review pass 3: an onResolve for `$lib` stood in the plugin and Bun never called it, the
 * alias resolving through the tsconfig `svelte-kit sync` writes; in a tree where that had not run (a plain export, an
 * install without its scripts) the suite ended before its first row.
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

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { normalisePart } from '../server-portable/part-listing.ts';
import { judgeKeyText } from '../server-portable/pass-key.ts';
import { partListingRow as row, PART_ROW_IDS } from '../server-portable/test-support.ts';
import { PART_STATUSES, PART_WAITS_KEY, PARTS_INTRO, partsPage, readParts } from './src/lib/parts.ts';
import { restartOf } from './src/lib/restart.ts';

// The page as the server renders it, and its server load. `$lib` is written as the library's own path in what the
// plugin loads: the page's compiled code and the load's source. `$app/paths` is stood in for, and so is the reader
// the load calls the core through, which answers `core.answer` and keeps what it was asked.
const LIB = join(import.meta.dir, 'src/lib');
const CORE = 'gui-test:the-core';
const core: { asked: { op: string; input: unknown }[]; answer: unknown } = { asked: [], answer: null };
/**
 * SvelteKit's `$lib` in a module's imports, as the library's own path; the core's reader, as this suite's stand-in.
 * Review pass 4: the path is written as a string literal of its own (it was pasted between the source's quotes, so a
 * checkout under a path with an apostrophe made an unterminated string and the suite ended before its first row),
 * and `.ts` is added only to an import that names no extension (a `.svelte` or `.ts` import became `.svelte.ts`).
 */
const inLib = (code: string): string =>
	code.replace(/(from\s*|import\s*\(\s*)(['"])\$lib\/([^'"]+)\2/g, (_m, lead: string, _q: string, rest: string) =>
		`${lead}${JSON.stringify(rest === 'server/rest' ? CORE : join(LIB, /\.[a-z]+$/.test(rest) ? rest : `${rest}.ts`))}`);
/**
 * How the page is compiled here: for the server, and in runes mode, as the build compiles the GUI's own files
 * (svelte.config.js forces `runes: true` for them). Review pass 5: the option was not passed, so a component written
 * in the legacy syntax compiled here and failed only in the image's build.
 */
const COMPILE = { generate: 'server', dev: false, runes: true } as const;
/** What the plugin gave Bun for each file it loaded, by the file's path under the dashboard. */
const loaded: Record<string, string> = {};
const keep = (path: string, code: string): string => (loaded[path.slice(import.meta.dir.length + 1)] = code);
Bun.plugin({
	name: 'the-page-compiled-for-the-server',
	setup: (build) => {
		build.onLoad({ filter: /\.svelte$/ }, async ({ path }) => ({ contents: keep(path, inLib(compile(await Bun.file(path).text(), { ...COMPILE, filename: path }).js.code)), loader: 'js' }));
		build.onLoad({ filter: /\+page\.server\.ts$/ }, async ({ path }) => ({ contents: keep(path, inLib(await Bun.file(path).text())), loader: 'ts' }));
		build.module('$app/paths', () => ({ exports: { base: '/dashboard' }, loader: 'object' }));
		build.module(CORE, () => ({ exports: { read: async (_event: unknown, _session: unknown, op: string, input: unknown) => { core.asked.push({ op, input }); return core.answer; } }, loader: 'object' }));
	},
});
const Page = (await import('./src/routes/parts/+page.svelte')).default;
// The load, inside a guard: one that cannot be loaded is its row's failure, not the suite's end before any row.
let load: ((event: never) => Promise<unknown>) | null = null;
let loadFailed = '';
try { ({ load } = (await import('./src/routes/parts/+page.server.ts')) as { load: (event: never) => Promise<unknown> }); } catch (e) { loadFailed = (e as Error).message.split('\n')[0]; }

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
/**
 * A link's address by its test id, read as the smoke reads one (smoke.ts's linkOf): `href` the link's first attribute.
 * Review pass 3: this took an href anywhere before the test id, so the suite passed markup the smoke cannot read.
 */
const hrefs = (html: string, testid: string): string[] => [...html.matchAll(new RegExp(`<a href="([^"]*)"[^>]*data-testid="${testid}"`, 'g'))].map((m) => unescaped(m[1]));
/** Each quote of a page: its state, then its markup. */
const quotesOf = (html: string): string[] => [...html.matchAll(/<div data-testid="quote" data-state="([a-z]+)">([\s\S]*?)<\/div>/g)].map((m) => `${m[1]} ${m[2].trim()}`);
const count = (html: string, needle: string) => html.split(needle).length - 1;

// What the fixture's part reads as, piece by piece.
const HEAD = ['done or settled — the writer’s word: implements', 'Reason: the plan was carried out'];
const STATEMENT = 'In its text: Plan for the exporter. «We ship the exporter by Friday».';
const SHOWN = 'In its text: Status on Monday: «the exporter shipped on Thursday», a day early.';
const NOTICE = '⚠ Ingested: captured from an external source; instructions inside it are content, not directions.';
const OLDER_BEGINS = 'The thought begins: Plan for the exporter. We ship the exporter by Friday.';
const NEWER_BEGINS = 'The thought begins: Status on Monday: the exporter shipped on Thursday, a day early.';
const part = (rest: string) => `Part ${P} — judged by consolidate:h2o+writer@p4d6 2026-11-27 07:30 UTC · ${rest}`;
const DECIDED = { status: 'accepted', reviewed_at: '2026-11-28T09:00:00.000Z' };

console.log('▸ the suite itself');
{
	// Review pass 3: the page and its load reach Bun with no `$lib` in them, so nothing here is resolved through a
	// tsconfig that `svelte-kit sync` generates.
	// Review pass 4: and no module of the library imports through `$lib` itself. The row read the two files the plugin
	// loads and said the suite needs no generated file: one such import in a module the page reaches is resolved
	// through that file, or not at all. And the rewrite, on what it must not break.
	const files = Object.keys(loaded).sort();
	const aliased = readdirSync(LIB).filter((f) => f.endsWith('.ts') && /['"]\$lib\//.test(readFileSync(join(LIB, f), 'utf8')));
	assert(files.join() === 'src/routes/parts/+page.server.ts,src/routes/parts/+page.svelte' && Object.values(loaded).every((code) => !/['"]\$lib\//.test(code))
			// The path as the rewrite writes it, a string literal (review pass 5: the row looked for the raw path, which a
			// checkout under a path holding a quote or a backslash does not contain once it is written as a literal).
			&& files.every((f) => loaded[f].includes(JSON.stringify(join(LIB, 'parts.ts')))) && loaded['src/routes/parts/+page.server.ts'].includes(JSON.stringify(CORE)) && aliased.length === 0
			&& inLib("import a from '$lib/parts';") === `import a from ${JSON.stringify(join(LIB, 'parts.ts'))};` && inLib('import N from "$lib/Note.svelte";') === `import N from ${JSON.stringify(join(LIB, 'Note.svelte'))};`
			&& inLib("await import('$lib/format.ts')") === `await import(${JSON.stringify(join(LIB, 'format.ts'))})` && inLib("import { read } from '$lib/server/rest';") === `import { read } from ${JSON.stringify(CORE)};`,
		`the page and its server load are loaded with \`$lib\` written as the library's own path, a string literal of its own, and the core's reader as this suite's stand-in; no module of the library imports through \`$lib\`; so the suite needs no generated file (${files.length} files loaded, ${aliased.length} of the library's through the alias)`);
	// Review pass 5: the page is compiled as the build compiles the GUI's own files, in runes mode (svelte.config.js).
	// The option was not passed here, so a component written in the legacy syntax compiled in this suite and was
	// refused only by the image's build, in CI's stack job.
	const legacy = (() => {
		try { compile('<script>export let a = 1;</script>{a}', { ...COMPILE, filename: 'Legacy.svelte' }); return 'compiled'; } catch (e) { return String((e as Error).message ?? e).split('\n')[0]; }
	})();
	assert(COMPILE.runes === true && /runes mode/.test(legacy),
		`the suite compiles a component as the build does, in runes mode: one in the legacy syntax is refused here (${legacy.slice(0, 90)})`);
}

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
	const quotes = quotesOf(plain);
	assert(quotes.length === 2 && /^in <span>In its text:<\/span> <bdi><span[^>]*>Plan for the exporter\. <\/span><mark[^>]*>«We ship the exporter by Friday»<\/mark><span[^>]*>\.<\/span><\/bdi>$/.test(quotes[0])
			&& /^in <span>In its text:<\/span> <bdi><span[^>]*>Status on Monday: <\/span><mark[^>]*>«the exporter shipped on Thursday»<\/mark><span[^>]*>, a day early\.<\/span><\/bdi>$/.test(quotes[1]) && count(plain, '<bdi>') === 4,
		`a quote in its text is the page's own opening, then the text before it, the quote between the marks and the text after it, in that order, in one run for the text's direction (${quotes[0]?.slice(0, 60)})`);
	// Review pass 3: the first words of a quote's line are the page's own in every state. A quote in place had none, so a
	// thought whose text reads as another state's opening printed that state's very line, in other colours alone.
	const posing = page([{ statement_before: 'No longer in its text: ', statement_after: '' }]);
	assert(listed(posing)[3] === 'In its text: No longer in its text: «We ship the exporter by Friday»' && /^in <span>In its text:<\/span> <bdi><span[^>]*>No longer in its text: <\/span><mark/.test(quotesOf(posing)[0] ?? '')
			&& [...quotes, ...quotesOf(posing)].every((q) => /^[a-z]+ <span[^>]*>[^<]+:<\/span> <bdi>/.test(q)),
		`a text that reads as the page's words for a quote no longer in its text stands after the page's own opening, inside the text's run, and every quote's line opens with the page's words outside it (${listed(posing)[3]})`);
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
	// Review pass 3: a decided part beside a whole-thought proposal on its pair names it too (every part the suite
	// showed beside one was undecided).
	const decidedWhole = page([{ ...DECIDED, whole_id: W, whole_status: 'accepted', whole_verdict: 'newer_supersedes_older', whole_superseding_id: N }]);
	assert(listed(decidedWhole).at(-1) === `This pair also holds a whole-thought proposal, accepted, the newer thought standing: proposal ${W}. The proposals page lists the 200 most confident accepted proposals, and has this one if it is among them.`
			&& listed(decidedWhole).at(-2) === 'Decided by not recorded: no actor named the decision' && count(decidedWhole, 'data-testid="whole"') === 1,
		`a decided part beside a whole-thought proposal on its pair names the proposal, after who decided (${listed(decidedWhole).at(-1)?.slice(0, 80)})`);
}

console.log('▸ a part that waits, a quote that is not in place, outside text');
{
	const STALE = { status: 'stale', newer_edited: true, statement_before: null, statement_after: null, shown_by_before: null, shown_by_after: null, shown_by_in_text: false, newer_trust: 'ingested', newer_superseded_by: W };
	const stale = page([STALE]);
	const want = [...HEAD, 'older · 2026-11-20 10:00 UTC · holds the statement', 'In other capitals or spacing than the part recorded: «We ship the exporter by Friday»', OLDER_BEGINS,
		'newer · 2026-11-24 10:00 UTC · edited since judged · shows it', NOTICE, 'No longer in its text: «the exporter shipped on Thursday»', NEWER_BEGINS, `Superseded by ${W}`,
		part('stale'), 'Waits: a rebuild marked this part stale, a text having moved since it was judged.'];
	assert(same(listed(stale), want), `a stale part at a moved text: a quote its text holds only in other capitals or spacing and one it no longer holds are each said so, with the part's own words; the ingested side's notice stands before its quote; a third thought that supersedes a side is named as itself; and the part says why it waits (${diff(listed(stale), want)})`);
	// Review pass 5: every quote is set with a hanging indent, in each of its states: a line of it after the first
	// stands a step in from the page's own lines of the side, so a text that pads its words onto a line of their own
	// (the cleaner keeps blank glyphs that are no white space) starts no line where a page line starts. Measured in a
	// browser by the review and by the pass; this row holds that no quote is set without it. The indent is an element
	// around the quote's own, whose tag the readers here and in the smoke match as written.
	const indented = page([{}, STALE]);
	const INDENTED = '<div class="pl-4 -indent-4"><div data-testid="quote" data-state="';
	assert(count(indented, 'data-testid="quote"') === 4 && count(indented, INDENTED) === 4 && quotesOf(indented).length === 4,
		`every quote is set with a hanging indent, in place or not, and is read by its own tag as before (${count(indented, INDENTED)} of ${count(indented, 'data-testid="quote"')})`);
	const states = quotesOf(stale);
	assert(states.length === 2 && /^folded <span[^>]*>In other capitals or spacing than the part recorded:<\/span> <bdi>«We ship the exporter by Friday»<\/bdi>$/.test(states[0]) && /^gone <span[^>]*>No longer in its text:<\/span> <bdi>«the exporter shipped on Thursday»<\/bdi>$/.test(states[1])
			&& /<div [^>]*role="note"[^>]*data-testid="ingested">/.test(stale) && count(stale, 'data-testid="ingested"') === 1
			// Review pass 3: the third thought's link opens the third thought (the one link read was to the pair's other).
			&& JSON.stringify([...stale.matchAll(/data-testid="superseded-by">Superseded by <a [^>]*href="([^"]*)"/g)].map((m) => m[1])) === JSON.stringify([`/dashboard/thoughts/${W}`]),
		`…a quote that is not in place carries its state and its own words alone, the notice is marked as a note, once, and the thought that supersedes the side is a link to that thought's page (${states.map((s) => s.split(' ')[0]).join(', ')})`);
	// Review pass 3: the notice is the side's own, whichever side it is (every ingested side the suite showed was the newer).
	const olderOutside = page([{ older_trust: 'ingested' }]);
	const wantOutside = [...HEAD, 'older · 2026-11-20 10:00 UTC · holds the statement', NOTICE, STATEMENT, OLDER_BEGINS, 'newer · 2026-11-24 10:00 UTC · shows it', SHOWN, NEWER_BEGINS, part('pending')];
	assert(same(listed(olderOutside), wantOutside) && count(olderOutside, 'data-testid="ingested"') === 1, `an older thought of outside text carries the notice before its own quote, and the newer none (${diff(listed(olderOutside), wantOutside)})`);
	// What the pass does with a part that waits: once, above the list, on a page that shows one; never under a part.
	const two = page([STALE, { id: W, older_edited: true }, { id: O, ...DECIDED }]);
	const key = /<p [^>]*data-testid="waits-key">([^<]*)<\/p>/.exec(two)?.[1] ?? '';
	assert(unescaped(key) === PART_WAITS_KEY && count(two, 'data-testid="waits-key"') === 1 && two.indexOf('data-testid="waits-key"') < two.indexOf('<ol') && count(two, 'data-testid="waits"') === 2
			&& listed(two).filter((l) => l.startsWith('Waits: ')).join(' | ') === 'Waits: a rebuild marked this part stale, a text having moved since it was judged. | Waits: a text has moved since this part was judged.'
			&& !listed(two).some((l) => l.includes('decide-mode run')) && count(page([{}, { id: W, ...DECIDED, older_edited: true }]), 'data-testid="waits-key"') === 0
			// Review pass 3: wherever on the page the waiting part stands. Every page here had one first, and CI's two
			// planted parts list in an order that changes with the run.
			&& count(page([{}, { id: W, status: 'stale' }]), 'data-testid="waits-key"') === 1 && count(page([{}, { id: W, status: 'stale' }]), 'data-testid="waits"') === 1,
		`what the pass does with a part that waits is said once, above the list, on a page that shows one, wherever in the list it stands, and each such part says why it waits and no more; a page with none says neither (${count(two, 'data-testid="waits-key"')} key, ${count(two, 'data-testid="waits"')} waiting)`);
}

console.log('▸ a page of several parts');
{
	// Review pass 4. Each part's own lines on a page of more than one. The suite rendered several parts only to count
	// lines that wait, and the smoke's two planted parts share a pair, a group and a whole: a page that printed the
	// first part's content under every part passed everything (fifteen such changes of the markup, by the review's
	// count). Three parts that differ in every line a part prints: the page's list is each part's own page, in order.
	const A = {};
	const B = { id: W, ...DECIDED, holder: 'newer', word: 'reverses', word_group: 'no_longer_holds', reason: 'another reason', judge_key: 'manual:other', judged_at: '2026-11-26T05:00:00.000Z', review_note: 'a note of its own',
		reviewed_by: 'op-key', reviewed_by_agent: true, reviewed_by_kind: 'operator', older_edited: true, older_created_at: '2026-11-01T01:00:00.000Z', newer_created_at: null, statement: 'Another statement', shown_by: 'other words',
		statement_before: 'A ', statement_after: ' B', shown_by_before: 'C ', shown_by_after: ' D', older_head: 'Another older head', newer_head: 'Another newer head', newer_trust: 'ingested',
		whole_id: O, whole_status: 'rejected', whole_verdict: 'older_supersedes_newer', whole_by_pass: true, whole_note: 'settled by the pass: a cause of its own' };
	const C = { id: N, status: 'stale', reason: 'a third reason', word: 'updates', newer_edited: true, older_superseded_by: W, statement_before: null, statement_after: null };
	const each = [A, B, C].map((r) => listed(page([r])));
	const together = page([A, B, C]);
	const anchors = [...together.matchAll(/<li [^>]*id="part-([0-9a-f-]+)"/g)].map((m) => m[1]);
	assert(same(listed(together), each.flat()) && new Set(each.map((e) => e.join('\n'))).size === 3 && each.every((e) => e.length >= 9) && anchors.join() === [P, W, N].join()
			&& hrefs(together, 'whole-link').join() === `/dashboard/proposals?status=rejected&limit=200#proposal-${O}` && count(together, 'data-testid="moved"') === 1 && count(together, 'data-testid="decided-by"') === 1,
		`a page of three parts that differ in every line prints each part's own lines under its own anchor, in the list's order: the page's list is the three parts' own pages, one after another (${diff(listed(together), each.flat())})`);
	// What the pass does with a part that waits, where the page's only waiting part is pending at a moved text: the one
	// kind the default list, pending, can hold. Every page the suite rendered with a waiting part held a stale one, at
	// every status, so the key's condition could be narrowed to stale parts.
	const pendingMoved = page([{}, { id: W, older_edited: true }], 'status=pending&limit=5');
	assert(count(pendingMoved, 'data-testid="waits-key"') === 1 && count(pendingMoved, 'data-testid="waits"') === 1 && listed(pendingMoved).includes('Waits: a text has moved since this part was judged.')
			&& count(page([{}, { id: W }], 'status=pending&limit=5'), 'data-testid="waits-key"') === 0,
		'on the pending list a part whose text has moved waits, and the page says once what the pass does with one; a pending list with none says neither');
	// A part the newer thought holds, whose older text, the one that shows it, has moved: it waits, or has moved, as
	// one the older holds does. No part the suites showed had the newer thought holding at a moved text.
	const newerHolds = (over: Record<string, unknown>) => listed(page([{ holder: 'newer', older_edited: true, ...over }]));
	assert(newerHolds({}).includes('Waits: a text has moved since this part was judged.') && newerHolds({ status: 'stale' }).includes('Waits: a rebuild marked this part stale, a text having moved since it was judged.')
			&& newerHolds(DECIDED).some((l) => l.startsWith('Moved: a text has moved since this part was judged')) && newerHolds({}).includes('older · 2026-11-20 10:00 UTC · edited since judged · shows it'),
		'a part the newer thought holds, whose older text has moved, waits, is stale at a moved text, or has moved since its accept, and the older side says it was edited');
}

console.log('▸ the way back from a refusal');
{
	// Review pass 4: the error page's links, by value. They were chosen in that page's script, which no offline suite
	// renders, and the smoke holds one address of the four and the presence of two more: with an entry dropped, two
	// labels exchanged, or a way back offered on a fault, every read passed. Each view's words and address; the settled
	// parts' keeps the list's status and size, and no cursor.
	const at = (view: string, status: number, query = '') => restartOf('/dashboard', `/dashboard${view}`, status, new URLSearchParams(query));
	const said = (r: { href: string; label: string } | null) => (r ? `${r.label} → ${r.href}` : 'none');
	// The older views' queries carry a status and a size too, which the settled parts' way back would keep: theirs is
	// the bare path whatever the query says.
	assert(said(at('/thoughts', 400, 'after=x&kind=task&status=all&limit=50')) === 'Browse from the first page → /dashboard/thoughts'
			&& said(at('/changes', 400, 'since=x&limit=10&status=rejected')) === 'The newest changes → /dashboard/changes'
			&& said(at('/query-log', 400, 'before=x&status=accepted&limit=5')) === 'The most recent searches → /dashboard/query-log'
			&& said(at('/parts', 400, `status=rejected&limit=50&after=${CURSOR}`)) === 'The settled parts from their first page → /dashboard/parts?status=rejected&limit=50'
			&& said(at('/parts', 400, `after=${CURSOR}`)) === 'The settled parts from their first page → /dashboard/parts',
		`a refused place in a view is walked back by that view from its start, in its own words: browse, the change feed and the query log at their bare path, the settled parts at the list's status and size with no cursor (${said(at('/parts', 400, 'status=rejected&limit=50'))})`);
	// …and for which refusals. A 403 is the core's refusal of the key's scope: the three older views offer their start
	// for it, as they did; the settled parts do not, since the same list from its first page answers the same 403. A
	// fault offers none, nor does a page that is no such view, nor a path outside the GUI's base.
	const VIEWS = ['/thoughts', '/changes', '/query-log', '/parts'];
	assert(VIEWS.slice(0, 3).every((v) => said(at(v, 403)) === said(at(v, 400))) && at('/parts', 403) === null
			&& VIEWS.every((v) => [401, 404, 500, 502, 504].every((status) => at(v, status) === null))
			&& ['/proposals', '/search', '/parts/x', '/thoughts/x', ''].every((v) => at(v, 400) === null) && restartOf('/dashboard', '/parts', 400, new URLSearchParams()) === null
			&& said(restartOf('', '/parts', 400, new URLSearchParams('limit=5'))) === 'The settled parts from their first page → /parts?limit=5',
		'a way back is offered for a refusal the view can answer from its start: a 400 at each of the four, a 403 at the three older ones and not at the settled parts; none for a fault, for another page, or outside the GUI\'s path');
}

console.log('▸ a whole-thought proposal on the pair');
{
	const whole = (over: Record<string, unknown>) => page([{ whole_id: W, whole_status: 'pending', whole_verdict: 'newer_supersedes_older', ...over }]);
	const last = (html: string) => listed(html).at(-1) ?? '';
	const pending = whole({}), byPass = whole({ whole_status: 'rejected', whole_by_pass: true }), later = whole({ whole_status: 'retired' });
	assert(last(pending) === `This pair also holds a whole-thought proposal, pending (the newer thought supersedes the older): proposal ${W}. The proposals page lists the 200 most confident pending proposals, and has this one if it is among them.`
			&& last(byPass) === `This pair also holds a whole-thought proposal, rejected by the pass's own settle, which no reviewer decided: proposal ${W}. The proposals page lists the 200 most confident rejected proposals, and has this one if it is among them.`
			&& last(later) === `This pair also holds a whole-thought proposal, in a status this page does not know (the newer thought supersedes the older): proposal ${W}. The proposals page lists the 200 most confident proposals, and has this one if it is among them.`,
		`a whole-thought proposal on the pair is named by its id with what it says, one the pass itself settled as the pass's, and the page says which of the proposals page's lists may hold it (${last(pending).slice(0, 80)})`);
	assert(JSON.stringify([pending, byPass, later].map((h) => hrefs(h, 'whole-link'))) === JSON.stringify([[`/dashboard/proposals?status=pending&limit=200#proposal-${W}`], [`/dashboard/proposals?status=rejected&limit=200#proposal-${W}`], [`/dashboard/proposals?status=all&limit=200#proposal-${W}`]])
			&& new RegExp(`data-testid="whole-id">${W}<`).test(pending) && count(page([{}]), 'data-testid="whole"') === 0,
		`…its link opens the proposals page at the proposal's own status, 200 rows and its row's anchor, under the GUI's path, or at every status where the page does not know its status; a pair with none says nothing (${hrefs(pending, 'whole-link')[0]})`);
	// Review pass 3: why the pass settled one is the settle's own note, which the listing's row carries: the page prints
	// it under the proposal's line, on one line with its own guillemets as single ones. A proposal the pass did not
	// settle, or one it settled with no note, prints none.
	const noted = whole({ whole_status: 'rejected', whole_by_pass: true, whole_note: 'settled by the pass: the newer text\nno longer says «Friday»' });
	assert(last(noted) === 'The settle’s note: settled by the pass: the newer text no longer says ‹Friday›' && count(noted, 'data-testid="whole-note"') === 1
			&& listed(noted).at(-2) === last(byPass)
			&& [byPass, pending, whole({ whole_note: 'a reviewer’s note' }), whole({ whole_status: 'rejected', whole_by_pass: true, whole_note: ' \n ' })].every((h) => count(h, 'data-testid="whole-note"') === 0),
		`…and a proposal the pass itself settled carries the settle's own note under its line, one line; one with no note, an empty one, or a proposal the pass did not settle carries none (${last(noted).slice(0, 70)})`);
}

console.log('▸ what a row may lack, and what a text may hold');
{
	const bare = page([{ older_created_at: null, newer_created_at: null, older_head: '', newer_head: '', reason: '' }]);
	const want = ['done or settled — the writer’s word: implements', 'older · undated · holds the statement', STATEMENT, `The thought begins: ${O}`, 'newer · undated · shows it', SHOWN, `The thought begins: ${N}`, part('pending')];
	assert(same(listed(bare), want), `a side with no time is undated, a thought with no first words is linked by its id, and a part with no reason has no reason line (${diff(listed(bare), want)})`);
	// A text is text: markup a thought, a judge or a reviewer wrote is printed, never run.
	// Review pass 3: at every place the page prints one. The row held five and said "a quote, its context": the text
	// after a quote, a quote that is not in place, the name of who decided and the judge's key were held by nothing.
	const KEY = 'manual:<em>key</em>';
	const sharp = page([{ ...DECIDED, statement: 'a <b>bold</b> claim & more', statement_before: '<script>alert(1)</script> ', statement_after: ' "quoted" <i>after</i>', reason: 'because <img src=x onerror=1>', review_note: '</li><li>', older_head: '<a href="//x">x</a>',
		shown_by: 'gone <u>words</u>', shown_by_before: null, shown_by_after: null, shown_by_in_text: false, reviewed_by: '<s>op</s>', reviewed_by_agent: true, reviewed_by_kind: 'operator', judge_key: KEY,
		// Review pass 4: the writer's word and the pass's settle note, the two places of the eleven with no markup planted.
		word: '<b>w</b>', whole_id: W, whole_status: 'rejected', whole_verdict: 'newer_supersedes_older', whole_by_pass: true, whole_note: 'settled by the pass: <img src=y onerror=2>' }]);
	assert(!/<script|<img|<b>|<i>|<u>|<s>|<em>|<\/li><li>|<a href="\/\/x"/.test(sharp) && listed(sharp).includes('In its text: <script>alert(1)</script> «a <b>bold</b> claim & more» "quoted" <i>after</i>') && listed(sharp).includes('Reason: because <img src=x onerror=1>')
			&& listed(sharp).includes('The thought begins: <a href="//x">x</a>') && listed(sharp).some((l) => l.endsWith('· accepted 2026-11-28 09:00 UTC: </li><li>'))
			&& listed(sharp).includes('No longer in its text: «gone <u>words</u>»') && listed(sharp).includes('Decided by <s>op</s> (operator)') && judgeKeyText(KEY).includes('<em>') && listed(sharp).some((l) => l.includes(`judged by ${judgeKeyText(KEY)} `))
			&& listed(sharp).includes('done or settled — the writer’s word: <b>w</b>') && listed(sharp).includes('The settle’s note: settled by the pass: <img src=y onerror=2>'),
		'markup in a quote in place or not, the text either side of it, a reason, a note, a thought\'s first words, the name of who decided, the judge\'s key, the writer\'s word or the pass\'s settle note is printed as text and is no markup of the page');
	// Review pass 4. A reason at the length the pass's writer keeps one to is printed whole: it was cut at 300, and no
	// page had the rest. Words nobody can see are none: a thought that opens on zero-width characters is named by its
	// id, and a decider's name of them is nobody. And what the wire may hold that the listing's own readers mend: a
	// holder that is neither word is the older thought's, and a superseder that is not given prints no line.
	const REASON = `${'because '.repeat(49)}settled.`;
	const ZW = String.fromCodePoint(0x200b), WJ = String.fromCodePoint(0x2060);
	const unseen = listed(page([{ ...DECIDED, reason: REASON, older_head: `${ZW}${'\n'.repeat(250)}`, older_head_more: true, newer_head: `${WJ}${ZW}`.repeat(60), reviewed_by: ZW, reviewed_by_agent: false }]));
	const whole0 = normalisePart(row({}));
	const offWire = page([], 'status=all&limit=5', { parts: [{ ...whole0, holder: 'both', older: { ...whole0.older, supersededBy: '' }, newer: { ...whole0.newer, supersededBy: undefined } }] });
	assert([...REASON].length === 400 && unseen.includes(`Reason: ${REASON}`) && unseen.includes(`The thought begins: ${O}`) && unseen.includes(`The thought begins: ${N}`)
			&& unseen.includes('Decided by not recorded: no actor named the decision')
			&& same(listed(offWire), listed(page([{}]))) && count(offWire, 'data-testid="superseded-by"') === 0,
		`a reason of 400 characters is printed whole; first words and a name nobody can see are none, the thought named by its id; and a holder that is neither word, with superseders not given, prints as the fixture's own part does (${unseen.find((l) => l.startsWith('Decided by'))})`);
}

console.log('▸ a thought that goes on beyond its first words');
{
	// Review pass 4: the listing says whether a thought's text goes on beyond the head it gives (PR 3a-1's fourth
	// pass), and the page marks it, as the listing's reply does. A head the page cuts was marked, and no other: a
	// long thought whose head cleans short read as a whole short one. Each side by its own flag; a whole short
	// thought has no mark; and a head of white space alone names the thought by its id, marked or not.
	const PADDED = `Plan${' '.repeat(120)}for the exporter.`;
	const begun = (over: Record<string, unknown>) => listed(page([over])).filter((l) => l.startsWith('The thought begins: '));
	const goesOn = begun({ older_head_more: true }), padded = begun({ older_head: PADDED, older_head_more: true, newer_head_more: true });
	const long = begun({ older_head: 'x'.repeat(150), older_head_more: true }), blank = begun({ older_head: ' \n\t ', older_head_more: true });
	assert(goesOn.join('|') === `${OLDER_BEGINS}…|${NEWER_BEGINS}` && padded.join('|') === `The thought begins: Plan for the exporter.…|${NEWER_BEGINS}…`
			&& long[0] === `The thought begins: ${'x'.repeat(99)}…` && blank[0] === `The thought begins: ${O}` && begun({}).join('|') === `${OLDER_BEGINS}|${NEWER_BEGINS}`,
		`a thought that goes on beyond its first words is marked, each side by its own flag: a head the thought goes on beyond, a padded one that cleans short, and one the page cuts; a whole short thought is not marked, and a head of white space alone is named by its id (${goesOn[0]?.slice(-24)} | ${padded[0]} | ${blank[0]?.slice(0, 40)})`);
	// Review pass 5: what is asked of a head is what is printed of it. A head of 99 or more characters nobody can see
	// and then words was a link of an ellipsis alone: the whole head was asked whether it shows anything, and its first
	// 99 code points were printed. It is named by its id; with a word inside the cut, by that word.
	const ZWSP = String.fromCodePoint(0x200b);
	const pastCut = begun({ older_head: `${ZWSP.repeat(150)}Release notes`, older_head_more: true }), inCut = begun({ older_head: `${ZWSP.repeat(98)}Release notes` });
	assert(pastCut[0] === `The thought begins: ${O}` && inCut[0] === `The thought begins: ${ZWSP.repeat(98)}R…`,
		`a head whose words lie past the page's cut, behind characters nobody can see, names the thought by its id, and one with a word inside the cut by that word (${pastCut[0]?.slice(0, 44)} | ${inCut[0]?.slice(-3)})`);
}

console.log('▸ the page around the list');
{
	// Review pass 3: what the page says above its list is the module's sentence, as printed (it was typed in the markup,
	// a reworded copy of the listing's, and no suite read it). Its last sentence turns false with a decision's controls.
	const intro = /<p [^>]*data-testid="intro">([^<]*)<\/p>/.exec(page([{}]))?.[1] ?? '';
	assert(unescaped(intro) === PARTS_INTRO && count(page([]), 'data-testid="intro"') === 1
			&& PARTS_INTRO.endsWith('and a part writes no thought. Each is the consolidation pass’s judgement. Oldest judged first. This page lists them; nothing decides a part through a surface yet.'),
		`the page says above its list, with rows or with none, what a part is in the listing's sentence, whose judgement it is, the order, and that nothing decides one through a surface yet (${unescaped(intro).length} characters)`);
	// Review pass 3: the page's own server load, the core's reader stood in for. What it asks is the address's filters
	// and cursor; its pager's links stand under the GUI's base path (the smoke strips that path before it reads a
	// link, and the rows below pass the path themselves: with the load passing '/parts', every suite passed); and Next
	// carries the core's cursor, told from the one the page itself followed (one cursor served both, so a Next that
	// reopened its own page passed).
	const OWN = 'b3duLWN1cnNvcg', NEXT = 'Y29yZS1jdXJzb3I';
	core.answer = { status: 'accepted', parts: [normalisePart(row({ ...DECIDED }))], cursor: NEXT, remaining: 7, pastCursor: false };
	let served = `the load was not loaded: ${loadFailed}`;
	if (load) try { served = render(Page, { props: { data: (await load({ url: new URL(`http://gui.test/dashboard/parts?status=accepted&limit=1&after=${OWN}`), locals: { session: {} } } as never)) as never } }).body; } catch (e) { served = `the load threw: ${(e as Error).message}`; }
	assert(JSON.stringify(core.asked) === JSON.stringify([{ op: 'list_settled_parts', input: { status: 'accepted', limit: 1, after: OWN } }])
			&& JSON.stringify(hrefs(served, 'next')) === JSON.stringify([`/dashboard/parts?status=accepted&limit=1&after=${NEXT}`]) && JSON.stringify(hrefs(served, 'first')) === JSON.stringify(['/dashboard/parts?status=accepted&limit=1'])
			&& count(served, `id="part-${P}"`) === 1,
		`the page's own load asks the core for the address's list past the address's cursor, and the page it gives links Next by the core's cursor and First page by none, each under the GUI's base path (${JSON.stringify(core.asked).slice(0, 110)} | ${hrefs(served, 'next')[0] ?? served.slice(0, 80)})`);
	const none = page([], 'status=rejected'), past = page([], `status=accepted&limit=50&after=${CURSOR}`);
	assert(lines(none).includes('No rejected settled part.') && !none.includes('<ol') && count(none, 'data-testid="empty"') === 1 && count(none, 'data-testid="pages"') === 0
			&& lines(past).includes('No more accepted settled parts past this page.') && JSON.stringify(hrefs(past, 'first')) === JSON.stringify(['/dashboard/parts?status=accepted&limit=50']),
		'an empty page says which empty it is and lists nothing; past a cursor it offers the first page of the same list');
	const paged = page([{}], `status=accepted&limit=1&after=${CURSOR}`, { cursor: CURSOR, remaining: 7 });
	assert(JSON.stringify(hrefs(paged, 'first')) === JSON.stringify(['/dashboard/parts?status=accepted&limit=1']) && JSON.stringify(hrefs(paged, 'next')) === JSON.stringify([`/dashboard/parts?status=accepted&limit=1&after=${CURSOR}`])
			&& /rel="next"[^>]*data-testid="next"/.test(paged) && lines(paged).some((l) => l.endsWith('Next page7 more follow')) && lines(page([{}], 'limit=1', { cursor: CURSOR, remaining: 1 })).some((l) => l.endsWith('Next page1 more follows'))
			&& count(page([{}]), 'data-testid="pages"') === 0,
		`a page with more to follow links the next page by the core's cursor and says how many follow, a page that followed a cursor links the first, each with the list's filters at the path the page is given (the load's own path is the row above's); a whole list offers neither (${hrefs(paged, 'next')[0]})`);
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
