<script lang="ts">
	import { base } from '$app/paths';
	import { when } from '$lib/format';
	import { PART_INGESTED, PART_MOVED, PART_STATUSES, PART_WAITS_KEY, PARTS_FORM_DEFAULTS, PARTS_INTRO, PARTS_LIMIT_MAX, reasonSaid } from '$lib/parts';
	import { tidy } from '$lib/tidy';
	import type { PageData } from './$types';

	// The page is markup, its labels and three sentences of its own: a side's first line (its label, its time, that
	// its text was edited since the part was judged, and whether it holds the statement or shows it), the thought that
	// supersedes a side, and the sentence around a whole-thought proposal. Every text a thought, a judge or a reviewer
	// wrote, the other sentences about a part's state and the empty page's words are $lib/parts's (review pass 1;
	// review pass 7: this said every sentence about a part's state is). test-parts-page.ts renders this file for each
	// state and holds what it prints (review pass 2).
	let { data }: { data: PageData } = $props();
	const apply = (e: Event) => (e.currentTarget as HTMLSelectElement).form?.requestSubmit();
	const tidyForm = tidy(PARTS_FORM_DEFAULTS);
</script>

<svelte:head><title>Settled parts · Daemonic Brain</title></svelte:head>

<section class="space-y-6">
	<h1 class="text-xl font-semibold">Settled parts</h1>

	<form method="GET" action="{base}/parts" onformdata={tidyForm} class="bg-bg-card border border-white/10 rounded-xl p-5 grid gap-3 sm:grid-cols-4 text-sm items-end" data-testid="filters" data-sveltekit-keepfocus data-sveltekit-noscroll>
		<label class="flex flex-col gap-1">Status
			<!-- The value on the select, not `selected` on an option: a choice the visitor made is kept by the browser over a
			     changed attribute, so after Back the menu named another status than the rows (review pass 1). -->
			<select name="status" onchange={apply} class="field" value={data.q.status}>
				{#each PART_STATUSES as s (s)}<option value={s}>{s}</option>{/each}
			</select>
		</label>
		<label class="flex flex-col gap-1">How many<input name="limit" type="number" min="1" max={PARTS_LIMIT_MAX} step="1" value={data.q.limit} class="field" /></label>
		<div><button type="submit" class="button">Apply</button></div>
	</form>

	<div class="bg-bg-card border border-white/10 rounded-xl p-5 space-y-4">
		<p class="text-sm text-text-muted" data-testid="intro">{PARTS_INTRO}</p>
		{#if data.empty !== null}
			<p class="text-sm text-text-muted" data-testid="empty">{data.empty}</p>
		{:else}
			<!-- What the pass does with a part that waits, once a page that shows one, as the listing says it once a reply
			     (review pass 2: it stood under every waiting part). -->
			{#if data.parts.some((p) => p.waits !== null)}
				<p class="text-xs text-amber-300 [overflow-wrap:anywhere]" data-testid="waits-key">{PART_WAITS_KEY}</p>
			{/if}
			<!-- As the other lists': no preload (a thought's page is a logged `fetch`), and a full load. -->
			<ol class="space-y-4" data-testid="parts" data-sveltekit-preload-data="off" data-sveltekit-reload>
				{#each data.parts as p (p.id)}
					<li class="border-t border-white/5 pt-3 text-sm space-y-2 min-w-0" id="part-{p.id}" data-testid="part">
						<div class="others-text [overflow-wrap:anywhere]">
							<span class="font-semibold">{p.group}</span> — the writer’s word: {p.word}
						</div>
						<!-- Where a thought of the pair is outside text the reason's line says so before the reason, in the
						     listing's words (review pass 7): the reason is printed above both sides and may repeat that
						     thought's words, so it stood above the side's own notice, which stays where it is. -->
						{#if p.reason}<div class="others-text text-text-muted [overflow-wrap:anywhere]" data-testid="reason">{reasonSaid(p.sides)}: {p.reason}</div>{/if}
						{#each p.sides as s (s.label)}
							<div class="pl-3 border-l border-white/10 space-y-0.5 [overflow-wrap:anywhere]" data-testid="side" data-holds={s.holds}>
								<div class="text-text-muted">{s.label} · {s.created_at ? when(s.created_at) : 'undated'}{s.edited ? ' · edited since judged' : ''} · {s.holds ? 'holds the statement' : 'shows it'}</div>
								<!-- Outside text is said before it is shown (SMD-1724), as the listing's reply says it. -->
								{#if s.ingested}<div class="text-xs text-amber-300" role="note" data-testid="ingested">{PART_INGESTED}</div>{/if}
								<!-- The quote in its thought's text as the text stands: the thought's own words either side, the quote
								     marked. The three pieces are one run for the text's direction (bdi): they are consecutive words of
								     one thought, laid out apart from the page's. Review pass 2: each piece was a run of its own, so a
								     right-to-left text's pieces stood in reverse order; no piece holds a direction control, which the
								     library drops (review pass 1). The run takes its direction from its first strong letter, and that
								     is wherever the listing's context begins: a text all in one direction reads in its own order, and
								     a text of two scripts can be drawn in the direction of the word its context opens on, its words out
								     of their order (review pass 6: this said the run is laid out "by its own letters"; SMD-4835 has
								     the direction a side's runs should take). The line's first words are the page's own in every
								     state, outside the run: a text that reads as one of them cannot stand first (review pass 3).
								     A hanging indent (app.css's others-text), on an element around the quote's own (review pass 5):
								     every line after the first stands a step in from the page's own lines. A text can put words on a
								     line of their own, by blank glyphs the cleaner keeps (U+3164, U+2800) or by its direction; that
								     line began where a page line begins, in a page line's size and colour. Review pass 6: the indent
								     was on the quote alone, and this said "it starts no such line now" while a thought's first words,
								     a judge's reason and a reviewer's note still did. Every line here that prints a text another wrote
								     carries the one class: the writer's word, the reason, each quote, each thought's first words, the
								     part's line (the judge's key and a reviewer's note), who decided, and the pass's note. The quote's
								     own tag is as it was: the suites read it as written. -->
								<div class="others-text"><div data-testid="quote" data-state={s.quote.state}>
									{#if s.quote.state === 'in'}
										<span>{s.quote.said}</span> <bdi><span class="text-text-muted">{s.quote.lead}</span><mark class="bg-transparent text-inherit font-semibold">«{s.quote.words}»</mark><span class="text-text-muted">{s.quote.trail}</span></bdi>
									{:else}
										<span class="text-amber-300">{s.quote.said}</span> <bdi>«{s.quote.words}»</bdi>
									{/if}
								</div></div>
								<!-- The thought itself, by its first words (the listing's "begins"): its page has its whole text and its trust. -->
								<div class="others-text text-xs text-text-muted">The thought begins: <a class="hover:text-primary-light underline" href="{base}/thoughts/{s.id}"><bdi>{s.begins || s.id}</bdi></a></div>
								{#if s.supersededBy}
									<div class="text-xs text-text-muted" data-testid="superseded-by">Superseded by <a class="hover:text-primary-light underline font-mono" href="{base}/thoughts/{s.supersededBy}">{s.supersededBy}</a>{s.supersededByOther ? `, the ${s.supersededByOther} thought of this pair` : ''}</div>
								{/if}
							</div>
						{/each}
						<div class="others-text text-xs text-text-muted [overflow-wrap:anywhere]">
							Part <span class="font-mono">{p.id}</span> — judged by {p.judgeKey} {when(p.judgedAt)} · {p.status}{p.reviewedAt ? ` ${when(p.reviewedAt)}` : ''}{p.reviewNote !== null ? `: ${p.reviewNote}` : ''}
						</div>
						{#if p.decidedBy !== null}<div class="others-text text-xs text-text-muted [overflow-wrap:anywhere]" data-testid="decided-by">Decided by {p.decidedBy}</div>{/if}
						{#if p.waits !== null}
							<div class="text-xs text-amber-300 [overflow-wrap:anywhere]" data-testid="waits">Waits: {p.waits}.</div>
						{/if}
						{#if p.movedSince}
							<div class="text-xs text-amber-300 [overflow-wrap:anywhere]" data-testid="moved">Moved: {PART_MOVED}.</div>
						{/if}
						{#if p.whole}
							<!-- By its id, as the listing names it: the proposals page reads the most confident 200 and follows no
							     cursor, so its row may not be on that page (review pass 1). The link asks for the proposal's own
							     status, where the page knows it: those 200 hold it whenever the 200 of every status do (review
							     pass 2). -->
							<div class="text-xs text-text-muted [overflow-wrap:anywhere]" data-testid="whole">
								This pair also holds a whole-thought proposal, {p.whole.said}: proposal <span class="font-mono" data-testid="whole-id">{p.whole.id}</span>. The <a href="{base}/proposals?status={p.whole.listedUnder}&limit=200#proposal-{p.whole.id}" class="hover:text-primary-light underline" data-testid="whole-link">proposals page</a> lists the 200 most confident {p.whole.listedUnder === 'all' ? '' : `${p.whole.listedUnder} `}proposals, and has this one if it is among them.
							</div>
							<!-- Why the pass settled it, in the settle's own note, as the listing prints it under its WHOLE line (review pass 3). -->
							{#if p.whole.settleNote !== null}<div class="others-text text-xs text-text-muted [overflow-wrap:anywhere]" data-testid="whole-note">The settle’s note: {p.whole.settleNote}</div>{/if}
						{/if}
					</li>
				{/each}
			</ol>
		{/if}
		{#if data.next || data.first}
			<!-- Client-side, as the other lists' pagers are: the address changes, so the page is read again.
			     href first: the smoke reads a link by its address and its testid (linkOf). -->
			<nav class="flex flex-wrap gap-4 text-sm" aria-label="Pages" data-testid="pages">
				{#if data.first}<a href={data.first} class="hover:text-primary-light underline" data-testid="first">First page</a>{/if}
				{#if data.next}<a href={data.next} rel="next" class="hover:text-primary-light underline" data-testid="next">Next page</a><span class="text-text-muted" data-testid="remaining">{data.remaining.toLocaleString('en-US')} more follow{data.remaining === 1 ? 's' : ''}</span>{/if}
			</nav>
		{/if}
	</div>
</section>
