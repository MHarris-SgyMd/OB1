<script lang="ts">
	import { base } from '$app/paths';
	import { page } from '$app/state';
	import { HOME } from '$lib/paths';
	import { restartOf } from '$lib/restart';
	import { readSearch, searchAddress } from '$lib/search';

	// A refusal the visitor can act on (rest.ts's words say how) is no fault of the GUI's.
	const refused = $derived(page.status === 400 || page.status === 403);
	// A place the core refused in a browse page, the change feed, the query log or the settled parts: the same view
	// from its start is the way back in. Which views, for which refusals and at which address is $lib/restart's, which a
	// suite holds by value (SMD-2280 PR 2a and 2b; SMD-4446 PR 3d-1, review pass 4).
	const restart = $derived(restartOf(base, page.url.pathname, page.status, page.url.searchParams));
	// A search by meaning the embedding provider kept past the GUI's deadline (rest.ts's 504): the same query by exact
	// text, which needs no provider, one click away (review pass 3) — as the search read it, trimmed and at its size,
	// through search.ts's own address (review pass 4: the size was dropped and the spaces it trimmed kept).
	const exact = $derived.by(() => {
		const s = readSearch(page.url.searchParams);
		if (page.status !== 504 || page.url.pathname !== `${base}/search` || s.query === '') return null;
		return searchAddress(`${base}/search`, { ...s, mode: 'text' }, 0);
	});
</script>

<svelte:head><title>{page.status} · Daemonic Brain</title></svelte:head>

<!-- Inside the layout, so the nav and sign-out stay; the message is the GUI's own (rest.ts), never the core's words. -->
<section class="bg-bg-card border border-white/10 rounded-xl p-5">
	<h1 class="text-xl font-semibold mb-2">{page.status === 404 ? 'Not found' : refused ? 'Refused' : 'Something went wrong'}</h1>
	<!-- SvelteKit's own words for a path no route serves are "Not Found", which the heading already says. -->
	<p class="text-sm text-text-muted" data-testid="error">{page.status === 404 && page.error?.message === 'Not Found' ? 'No page at this address.' : (page.error?.message ?? '')}</p>
	<p class="text-sm mt-4 flex flex-wrap gap-4">
		{#if restart}<a class="hover:text-primary-light" href={restart.href} data-testid="restart">{restart.label}</a>{/if}
		{#if exact}<a class="hover:text-primary-light" href={exact} data-testid="exact">Search this by exact text</a>{/if}
		<a class="hover:text-primary-light" href={HOME}>Back to the overview</a>
	</p>
</section>
