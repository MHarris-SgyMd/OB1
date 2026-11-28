<script lang="ts">
	import { base } from '$app/paths';
	import { when } from '$lib/format';
	import { PART_STATUSES } from '$lib/parts';
	import { tidy } from '$lib/tidy';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const apply = (e: Event) => (e.currentTarget as HTMLSelectElement).form?.requestSubmit();
	const tidyForm = tidy({ status: 'pending', limit: '25' });
	type Part = PageData['parts'][number];
	/** Who decided a row, in the listing's words (render.ts's reviewerText): the kind then, else now, said so. */
	const decidedBy = (r: Part['reviewer']) => {
		if (!r) return 'not recorded: no actor named the decision';
		const kind = r.kind ?? (r.kindNow ? `${r.kindNow} — classified after it decided` : 'kind not classified');
		if (r.name && r.agentRecorded) return `${r.name} (${kind})`;
		if (r.name) return `${r.name}, no agent id recorded`;
		return `an agent with no name (${kind})`;
	};
	/** Why an undecided part is not a reviewer's to read yet (the listing's WAITS line). */
	const WAITS: Record<string, string> = {
		stale: 'a rebuild marked this part stale',
		'stale-moved': 'a rebuild marked this part stale, a text having moved since it was judged',
		moved: 'a text has moved since this part was judged',
	};
</script>

<svelte:head><title>Settled parts · Daemonic Brain</title></svelte:head>

<section class="space-y-6">
	<h1 class="text-xl font-semibold">Settled parts</h1>

	<form method="GET" action="{base}/parts" onformdata={tidyForm} class="bg-bg-card border border-white/10 rounded-xl p-5 grid gap-3 sm:grid-cols-4 text-sm items-end" data-testid="filters" data-sveltekit-keepfocus data-sveltekit-noscroll>
		<label class="flex flex-col gap-1">Status
			<select name="status" onchange={apply} class="field">
				{#each PART_STATUSES as s (s)}<option value={s} selected={data.q.status === s}>{s}</option>{/each}
			</select>
		</label>
		<label class="flex flex-col gap-1">How many<input name="limit" type="number" min="1" max="200" step="1" value={data.q.limit} class="field" /></label>
		<div><button type="submit" class="button">Apply</button></div>
	</form>

	<div class="bg-bg-card border border-white/10 rounded-xl p-5 space-y-4">
		<p class="text-sm text-text-muted">
			Each is a statement in one thought that the other thought of its pair shows is no longer true or no longer open, as the consolidation pass judged it. Both thoughts stand whatever is decided, and a part writes no thought. Oldest judged first. This page lists them; nothing decides a part through a surface yet.
		</p>
		{#if data.parts.length === 0}
			<p class="text-sm text-text-muted" data-testid="empty">{data.q.after ? `No more ${data.q.status === 'all' ? '' : `${data.q.status} `}settled parts past this page.` : `No ${data.q.status === 'all' ? '' : `${data.q.status} `}settled part.`}</p>
		{:else}
			<!-- As the other lists': no preload (a thought's page is a logged `fetch`), and a full load. -->
			<ol class="space-y-4" data-testid="parts" data-sveltekit-preload-data="off" data-sveltekit-reload>
				{#each data.parts as p (p.id)}
					<li class="border-t border-white/5 pt-3 text-sm space-y-2 min-w-0" id="part-{p.id}">
						<div class="[overflow-wrap:anywhere]">
							<span class="font-semibold">{p.group ?? 'settled'}</span> — the writer’s word: {p.word}
						</div>
						{#if p.reason}<div class="text-text-muted [overflow-wrap:anywhere]">Reason: {p.reason}</div>{/if}
						{#each p.sides as s (s.label)}
							<div class="pl-3 border-l border-white/10 space-y-0.5 [overflow-wrap:anywhere]" data-testid="side">
								<div class="text-text-muted">{s.label} · {s.created_at ? when(s.created_at) : 'undated'}{s.edited ? ' · edited since judged' : ''} · {s.holds ? 'holds the statement' : 'shows it'}</div>
								<!-- The quote in its thought's text as the text stands: the thought's own words either side, the quote marked. -->
								<div data-testid="quote" data-state={s.quote.state}>
									{#if s.quote.state === 'in'}
										<span class="text-text-muted">{s.quote.lead}</span><mark class="bg-transparent text-inherit font-semibold">«{s.quote.words}»</mark><span class="text-text-muted">{s.quote.trail}</span>
									{:else}
										<span class="text-amber-300">{s.quote.state === 'folded' ? 'In other capitals or spacing than the part recorded:' : 'No longer in its text:'}</span> «{s.quote.words}»
									{/if}
								</div>
								<!-- The thought itself, by its first words (the listing's "begins"): its page has its whole text and its trust. -->
								<div class="text-xs text-text-muted">The thought begins: <a class="hover:text-primary-light underline" href="{base}/thoughts/{s.id}">{s.begins || s.id}</a></div>
							</div>
						{/each}
						<div class="text-xs text-text-muted [overflow-wrap:anywhere]">
							Part <span class="font-mono">{p.id}</span> — judged by {p.judgeKey} {when(p.judgedAt)} · {p.status}{p.reviewedAt ? ` ${when(p.reviewedAt)}` : ''}{p.reviewNote ? `: ${p.reviewNote}` : ''}
						</div>
						{#if p.decided}<div class="text-xs text-text-muted [overflow-wrap:anywhere]" data-testid="decided-by">Decided by {decidedBy(p.reviewer)}</div>{/if}
						{#if p.waits}
							<div class="text-xs text-amber-300 [overflow-wrap:anywhere]" data-testid="waits">Waits: {WAITS[p.waits]}. A decide-mode pass takes such a part up: its pair is judged again or, where nothing will judge the pair again, the part is removed.</div>
						{/if}
						{#if p.movedSince}
							<div class="text-xs text-amber-300 [overflow-wrap:anywhere]" data-testid="moved">A text has moved since this part was judged: it was accepted on the earlier text.</div>
						{/if}
						{#if p.whole}
							<div class="text-xs text-text-muted [overflow-wrap:anywhere]" data-testid="whole">
								This pair also holds a whole-thought <a class="hover:text-primary-light underline" href="{base}/proposals?status=all&limit=200#proposal-{p.whole.id}">proposal</a>{p.whole.status ? `, ${p.whole.status}` : ''}{p.whole.stands ? `, the ${p.whole.stands} thought standing` : ` (${p.whole.verdict})`}.
							</div>
						{/if}
					</li>
				{/each}
			</ol>
		{/if}
		{#if data.next || data.first}
			<nav class="flex flex-wrap gap-4 text-sm" aria-label="Pages" data-sveltekit-reload>
				<!-- href first: the smoke reads a link by its address and its testid (linkOf). -->
				{#if data.first}<a href={data.first} class="hover:text-primary-light underline" data-testid="first">First page</a>{/if}
				{#if data.next}<a href={data.next} class="hover:text-primary-light underline" data-testid="next">Next page</a><span class="text-text-muted" data-testid="remaining">{data.remaining.toLocaleString('en-US')} more follow{data.remaining === 1 ? 's' : ''}</span>{/if}
			</nav>
		{/if}
	</div>
</section>
