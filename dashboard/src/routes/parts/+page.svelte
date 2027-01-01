<script lang="ts">
	import { base } from '$app/paths';
	import { when } from '$lib/format';
	import { PART_NOTE_MAX, partOffers } from '$lib/part-decision';
	import { firstPageOf, PART_INGESTED, PART_MOVED, PART_STATUSES, PART_WAITS_KEY, PARTS_FORM_DEFAULTS, PARTS_LIMIT_MAX, partsIntro, reasonSaid, sideNamed } from '$lib/parts';
	import { tidy } from '$lib/tidy';
	import type { ActionData, PageData } from './$types';

	// The page is markup, its labels and three sentences of its own: a side's first line (its label, its time, that
	// its text was edited since the part was judged, and whether it holds the statement or shows it), the thought that
	// supersedes a side, and the sentence around a whole-thought proposal. Every text a thought, a judge or a reviewer
	// wrote, the other sentences about a part's state and the empty page's words are $lib/parts's (review pass 1;
	// review pass 7: this said every sentence about a part's state is). test-parts-page.ts renders this file for each
	// state and holds what it prints (review pass 2).
	//
	// A decision's form (SMD-4446 PR 3d-2) is markup too: which buttons a row offers and their words, what a decision
	// that landed says and what a refusal says are $lib/part-decision's. Two sentences at the top are the page's own:
	// where to look for a part a refusal names and this page does not list, and the line that points to a refused
	// row. A row's form carries what the page showed of its part, the status and a decided part's time, which the
	// core compares with the part as it is.
	let { data, form }: { data: PageData; form: ActionData } = $props();
	const apply = (e: Event) => (e.currentTarget as HTMLSelectElement).form?.requestSubmit();
	const tidyForm = tidy(PARTS_FORM_DEFAULTS);
	type Part = PageData['parts'][number];
	/** A decision's action with the page's own place (the load's, defaults left out, the cursor in it), so the page after it, a refusal's or the redirect's, lists the same rows. */
	const actionOf = (name: 'accept' | 'reject') => `?/${name}${data.here ? `&${data.here}` : ''}`;
	/** A part as a button's label names it: its id's first eight characters, enough to tell the page's rows apart. */
	const short = (id: string) => id.slice(0, 8);
	/**
	 * A refusal of a decision on this row: said beside it, with "Accept anyway" where force waives it and the row
	 * still takes an accept. That button is the row's own form's (PR 3d-2's review pass 1: it was a form of its own,
	 * which posted the note of the refused decision while the row's field beside it, filled with that note, could be
	 * changed: a reason typed after reading both thoughts was dropped). It posts what the row shows now and the note
	 * as its field holds it, with force.
	 */
	const refusalOf = (p: Part) => (form?.id === p.id ? form : null);
	/**
	 * A refusal said beside no row (no part named, or one this page does not list: gone, on another page, or out of
	 * the status since) is said at the top, with where to look and, where force waives it, "Accept anyway".
	 */
	const unplaced = $derived(form?.error && !data.parts.some((p) => p.id === form?.id) ? form : null);
	/**
	 * The part a refusal stands beside, for the line at the top that points to it (PR 3d-2's review pass 1). The
	 * answer to a refused decision is a new document, which opens at its top: on a list of 25 to 200 parts a refusal
	 * beside a row far down was out of view, and the page looked as if the decision had been made.
	 */
	const placed = $derived(form?.error && form.id && !unplaced ? form : null);
</script>

<svelte:head><title>Settled parts · Daemonic Brain</title></svelte:head>

<section class="space-y-6">
	<h1 class="text-xl font-semibold">Settled parts</h1>

	<!-- A decision's flash beside a refusal said at the top, not hidden by it: a double submit's second post is refused
	     while its first landed, and the load has spent the cookie (the proposals page's review pass 2). -->
	{#if data.done}
		<p class="text-sm" role="status" data-testid="review-done">{data.done}</p>
	{/if}
	{#if unplaced}
		<!-- Where to look, but for a part gone: no status lists that one. Where the refusal says the status the part
		     is in now, that status's list, a link away (PR 3d-2's review pass 2: a part decided since has left the
		     pending list, and the refusal's last words sent its reader to a row this page did not hold). -->
		<p class="text-sm text-amber-300 [overflow-wrap:anywhere]" role="alert" data-testid="review-error">{unplaced.error}{#if unplaced.id && !unplaced.gone}{' '}(part <span class="font-mono">{unplaced.id}</span> is not on this page{#if unplaced.now}: it is under <a href={firstPageOf({ status: unplaced.now, limit: data.q.limit }, `${base}/parts`)} class="underline hover:text-primary-light" data-testid="review-where">Status “{unplaced.now}”</a> now, a list oldest judged first, a page at a time{:else}: it may be on another page of this list, or under another status; Status “all” lists every part, oldest judged first, a page at a time{/if}){/if}</p>
		{#if unplaced.id && unplaced.forceable}
			<!-- "Accept anyway" for a part this page does not list: no row's form can carry it, so the decision as it was
			     posted, the read and the note with it, and force. No field beside it holds the note. -->
			<form method="POST" action={actionOf('accept')} data-testid="force">
				<input type="hidden" name="id" value={unplaced.id} />
				<input type="hidden" name="was" value={unplaced.was ?? ''} />
				{#if unplaced.wasAt}<input type="hidden" name="was_at" value={unplaced.wasAt} />{/if}
				<input type="hidden" name="note" value={unplaced.note} />
				<input type="hidden" name="force" value="1" />
				<button type="submit" class="button text-xs" aria-label="Accept anyway, part {short(unplaced.id)}">Accept anyway</button>
			</form>
		{/if}
	{/if}
	{#if placed?.id}
		<!-- Where the refusal is: the row's own line is the alert, and this one the way to it from the top of the page.
		     PR 3d-2's review pass 2: it said "refused, and nothing was written" of every decision that did not land,
		     one the brain did not answer in time among them, which may have been made. PR 3d-2's review pass 3: and
		     then "That decision was not made" of a second click's post, refused because the first click had made it.
		     A decision the brain did not confirm is said as one that may have been made. Of every other the line says
		     what holds on each path to it, that this post changed nothing, and the row says the rest. -->
		<p class="text-sm text-amber-300" data-testid="review-refused">{placed.unsure ? 'That decision may have been made, though the brain did not confirm it' : 'That post changed nothing'}: <a href="#part-{placed.id}" class="underline hover:text-primary-light">the row of part <span class="font-mono">{short(placed.id)}</span></a> says {placed.unsure ? 'what is known' : 'why'}.</p>
	{/if}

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
		<p class="text-sm text-text-muted" data-testid="intro">{partsIntro(data.canReview)}</p>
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
					{@const refused = refusalOf(p)}
					{@const offers = partOffers(p.status)}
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
								<div class="text-text-muted">{sideNamed(s.label)} · {s.created_at ? when(s.created_at) : 'undated'}{s.edited ? ' · edited since judged' : ''} · {s.holds ? 'holds the statement' : 'shows it'}</div>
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
						{#if refused}
							<!-- Before the form, so the words are read before its buttons, and described on them too, so a reader
							     Tabbing back hears why. The row above is the part as it is now: the load runs again after a refused
							     decision. -->
							<p class="text-sm text-amber-300 [overflow-wrap:anywhere]" role="alert" data-testid="review-error" id="refusal-{p.id}">{refused.error}{refused.reread ? ` ${refused.reread}` : ''}</p>
						{/if}
						{#if data.canReview && (offers.accept || offers.reject)}
							<!-- One form, a button per decision the part's status takes (SMD-4446 PR 3d-2): the clicked button's
							     formaction, the page's place in it. The form carries the read: the part's status as this row shows
							     it and, decided, the time of that decision as the listing gave it. The note is the visitor's own
							     text, in a field; no line of the form prints a text another wrote. -->
							<form method="POST" class="flex flex-wrap gap-2 items-end" data-testid="review" aria-label="Decide part {p.id}">
								<!-- The form's default button, disabled: Enter in the note submits nothing, where it would click the
								     first button, a decision made under a note typed for the other (the proposals page's review pass 1). -->
								<button type="submit" disabled hidden aria-hidden="true" tabindex="-1"></button>
								<input type="hidden" name="id" value={p.id} />
								<input type="hidden" name="was" value={p.status} />
								{#if p.decidedBy !== null && p.reviewedAt}<input type="hidden" name="was_at" value={p.reviewedAt} />{/if}
								<!-- The note before the decisions, so the keyboard's order is type, then decide. -->
								<label class="flex flex-col gap-1 text-xs grow">Note (optional)
									<!-- A refused decision's note comes back only where this row still offers that decision (review pass
									     3): a part another reviewer accepted first lists as accepted, offering the reject alone, and a note
									     typed for the accept stood in that form's field, a click from being recorded with the reject. -->
									<input name="note" maxlength={PART_NOTE_MAX} class="field" value={refused?.decision && offers[refused.decision] ? refused.note : ''} />
								</label>
								{#if offers.accept}<button type="submit" formaction={actionOf('accept')} class="button text-xs" aria-label="{offers.accept}, part {short(p.id)}" aria-describedby={refused ? `refusal-${p.id}` : undefined}>{offers.accept}</button>{/if}
								{#if offers.reject}<button type="submit" formaction={actionOf('reject')} class="button text-xs" aria-label="{offers.reject}, part {short(p.id)}" aria-describedby={refused ? `refusal-${p.id}` : undefined}>{offers.reject}</button>{/if}
								<!-- After a refusal force waives, where the row still takes an accept: the same form, so the read this
								     row shows and the note as its field holds it now, and force by the button's own name. -->
								{#if refused?.forceable && offers.accept}<button type="submit" formaction={actionOf('accept')} name="force" value="1" class="button text-xs" data-testid="anyway" aria-label="Accept anyway, part {short(p.id)}" aria-describedby="refusal-{p.id}">Accept anyway</button>{/if}
							</form>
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
