<script lang="ts">
	import { base } from '$app/paths';
	import { when } from '$lib/format';
	import { reasonSaid, sideNamed } from '$lib/parts';
	import { tidy } from '$lib/tidy';
	import { ingestedNotice } from '../../../../server-portable/core/filter.ts';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();
	const apply = (e: Event) => (e.currentTarget as HTMLSelectElement).form?.requestSubmit();
	const tidyForm = tidy({ status: 'pending', lineage: 'any', limit: '25' });
	type Proposal = PageData['proposals'][number];
	type Side = Proposal['newer'];
	/** Who wrote a side, in the read tools' By: line's words (render.ts's actorLine and proposalWriterLine). */
	const by = (s: Side) => {
		if (!s.writer) return null;
		const w = s.writer;
		const line = !w.name && !w.kind && !w.trust ? 'not recorded' : `${w.name || 'an unnamed key'} (${w.kind ?? 'kind not classified'}) · trust ${w.trust ?? 'not recorded'}`;
		return w.captureOnly ? `${line} · a capture-only key’s text` : line;
	};
	/** A side's notice of outside text: its writer's trust, and none where the listing read no writer. */
	const noticeOf = (s: Side) => (s.writer ? ingestedNotice({ trust: s.writer.trust }) : null);
	/**
	 * What a proposal's reason stands behind (SMD-4849): `Reason`, and where a side is outside text, that said before the
	 * reason, naming the side, or either, in the settled parts page's words (reasonSaid, render.ts's proposalReasonLabel
	 * for the tool's listing). The judge writes its reason after reading both thoughts and may repeat either, and the page
	 * prints it above both sides, so it stood above the notice of the side it may repeat. Each side's notice stays on it.
	 */
	const reasonOf = (p: Proposal) => reasonSaid([{ label: 'older', ingested: noticeOf(p.older) !== null }, { label: 'newer', ingested: noticeOf(p.newer) !== null }]);
	const decided = (p: Proposal) => p.status === 'accepted' || p.status === 'rejected';
	/** A row's reject in its state's words: an accepted row's undoes the accept, a rejected row's replaces the reject. */
	const rejectWords = (p: Proposal) => (p.status === 'accepted' ? 'Reject (undo the accept)' : p.status === 'rejected' ? 'Reject again' : 'Reject');
	/** A decision's action with the page's filters (the load's, defaults left out), so the page after it — a refusal's, or the redirect's — lists the same rows. */
	const actionOf = (name: 'accept' | 'reject') => `?/${name}${data.filters ? `&${data.filters}` : ''}`;
	/** A proposal as a button's label names it: its id's first eight characters, enough to tell the page's rows apart (review pass 3: the whole id read on every button). */
	const short = (id: string) => id.slice(0, 8);
	/**
	 * A refusal of a decision on this row: said beside it, with "Accept anyway" where force waives it and the row still
	 * takes an accept. That button is the row's own form's (SMD-5414, as the settled parts page's is since its review
	 * pass 1: it was a form of its own, which posted the note of the refused decision while the row's field beside it,
	 * filled with that note, could be changed, so a reason typed after the refusal was dropped). It posts the note as
	 * the field holds it, with force, and the side the refused accept named.
	 */
	const refusalOf = (p: Proposal) => (form?.id === p.id ? form : null);
	/**
	 * A refusal said beside no row — none named, or one the page no longer lists (gone, decided since, moved to another
	 * page or out of the status) — is said at the top, with where to look and, where force waives it, "Accept anyway"
	 * (review pass 1: it was dropped, the page looking as if nothing was asked).
	 */
	const unplaced = $derived(form?.error && !data.proposals.some((p) => p.id === form?.id) ? form : null);
	/**
	 * The proposal a refusal stands beside, for the line at the top that points to it (SMD-5414, as the settled parts
	 * page's). The answer to a refused decision is a new document, which opens at its top: on a list of up to 200 rows
	 * a refusal beside a row far down was out of view, and the page looked as if the decision had been made.
	 */
	const placed = $derived(form?.error && form.id && !unplaced ? form : null);
	/** The side a refused accept named (an undirected verdict's), which its "Accept anyway" posts as its force value and names. */
	const anywaySide = (r: NonNullable<typeof form>) => (r.direction ? `: ${r.direction} stands` : '');
</script>

<svelte:head><title>Proposals · Daemonic Brain</title></svelte:head>

<section class="space-y-6">
	<h1 class="text-xl font-semibold">Supersession proposals</h1>

	<!-- A decision's flash beside a refusal said at the top, not hidden by it: a double submit's second post is refused
	     while its first landed, and the load has spent the cookie (review pass 2). -->
	{#if data.done}
		<p class="text-sm" role="status" data-testid="review-done">{data.done}</p>
	{/if}
	{#if unplaced}
		<!-- Where to look, but for a proposal gone: no filter lists that one (review pass 2). The list is paged (SMD-3303). -->
		<p class="text-sm text-amber-300 [overflow-wrap:anywhere]" role="alert" data-testid="review-error">{unplaced.error}{#if unplaced.id && !unplaced.gone}{' '}(proposal <span class="font-mono">{unplaced.id}</span> is not on this page: it may be on another page of this list, or under another status; Status “all” lists every proposal, most confident first, a page at a time){/if}</p>
		{#if unplaced.id && unplaced.forceable}
			<!-- "Accept anyway" for a proposal this page does not list: no row's form can carry it, so the decision as it
			     was posted, the side and the note with it, and force. No field beside it holds the note. -->
			<form method="POST" action={actionOf('accept')} data-testid="force">
				<input type="hidden" name="id" value={unplaced.id} />
				{#if unplaced.direction}<input type="hidden" name="direction" value={unplaced.direction} />{/if}
				<input type="hidden" name="note" value={unplaced.note ?? ''} />
				<input type="hidden" name="force" value="1" />
				<button type="submit" class="button text-xs" aria-label="Accept anyway, proposal {short(unplaced.id)}">Accept anyway</button>
			</form>
		{/if}
	{/if}
	{#if placed?.id}
		<!-- Where the refusal is (SMD-5414, as the settled parts page's line): the row's own line is the alert, and this
		     one the way to it from the top of the page. A decision the brain did not confirm is said as one that may have
		     been made; of every other, that this post changed nothing, and the row says why. -->
		<p class="text-sm text-amber-300" data-testid="review-refused">{placed.unsure ? 'That decision may have been made, though the brain did not confirm it' : 'That post changed nothing'}: <a href="#proposal-{placed.id}" class="underline hover:text-primary-light">the row of proposal <span class="font-mono">{short(placed.id)}</span></a> says {placed.unsure ? 'what is known' : 'why'}.</p>
	{/if}

	<!-- A GET form: its fields are the address, and a new filter starts at the first page (no cursor rides it, SMD-3303). -->
	<form method="GET" action="{base}/proposals" onformdata={tidyForm} class="bg-bg-card border border-white/10 rounded-xl p-5 grid gap-3 sm:grid-cols-4 text-sm items-end" data-testid="filters" data-sveltekit-keepfocus data-sveltekit-noscroll>
		<!-- Each menu's value on the select, not `selected` on an option: a choice the visitor made is kept by the browser
		     over a changed attribute, so after Back the menu named another choice than the rows (SMD-4612). -->
		<label class="flex flex-col gap-1">Status
			<select name="status" onchange={apply} class="field" value={data.q.status}>
				{#each ['pending', 'accepted', 'rejected', 'stale', 'all'] as s (s)}<option value={s}>{s}</option>{/each}
			</select>
		</label>
		<label class="flex flex-col gap-1">Lineage pairs
			<select name="lineage" onchange={apply} class="field" value={data.q.lineage}>
				<option value="any">with the rest</option>
				<option value="only">only</option>
				<option value="none">left out</option>
			</select>
		</label>
		<label class="flex flex-col gap-1">How many<input name="limit" type="number" min="1" max="200" step="1" value={data.q.limit} class="field" /></label>
		<div><button type="submit" class="button">Apply</button></div>
	</form>

	<div class="bg-bg-card border border-white/10 rounded-xl p-5 space-y-4">
		<p class="text-sm text-text-muted">
			The consolidation pass proposes; nothing is written to a thought until a reviewer accepts a proposal{data.canReview ? ' — here, or' : ''} through <code>cd db &amp;&amp; bun consolidate.ts --url $DATABASE_URL --accept</code> or <code>--reject</code>, or the review_supersession_proposal tool. An accept writes the side that stands as superseding the other; a reject records the decision and undoes an accept’s pointer. Most confident first. Before an accept, read the pair in <code>--list</code> or the list_supersession_proposals tool: they name the writer flags and the pointers an accept would clear, which this page does not; an accept the brain’s checks refuse is said here, with the way to accept it anyway.
		</p>
		{#if !data.reviewersRead && data.proposals.some(decided)}
			<p class="text-sm text-text-muted" data-testid="reviewers-unread">Who decided each row is not shown: this brain is short of migration 114.</p>
		{/if}
		{#if data.cursorRefused}
			<!-- A cursor the core refused (SMD-3303): said here, the list's first page below, not as the error page. -->
			<p class="text-sm text-amber-300 [overflow-wrap:anywhere]" role="alert" data-testid="cursor-refused">{data.cursorRefused}</p>
		{:else if data.proposals.length === 0}
			<!-- Past a cursor, an empty page is the list's end (its last rows decided or gone since), not an empty list. -->
			<p class="text-sm text-text-muted" data-testid="empty">{data.first ? 'No more ' : 'No '}{data.q.status === 'all' ? '' : `${data.q.status} `}{data.first ? 'proposals' : 'proposal'}{data.q.lineage === 'only' ? ' on a lineage pair' : data.q.lineage === 'none' ? ' off a lineage pair' : ''}{data.first ? ' past this page' : ''}.</p>
		{:else}
			<!-- As the other lists': no preload (a thought's page is a logged `fetch`), and a full load. -->
			<ol class="space-y-4" data-testid="proposals" data-sveltekit-preload-data="off" data-sveltekit-reload>
				{#each data.proposals as p (p.id)}
					{@const refused = refusalOf(p)}
					<li class="border-t border-white/5 pt-3 text-sm space-y-2 min-w-0" id="proposal-{p.id}">
						<div class="[overflow-wrap:anywhere]">
							<span class="font-semibold">{p.confidence.toFixed(2)}</span> — {p.verdict}{#if p.lineage}<span class="ml-2 text-amber-300">lineage pair: one side derives from the other</span>{/if}
						</div>
						{#if p.reason}<div class="text-text-muted [overflow-wrap:anywhere]" data-testid="reason">{reasonOf(p)}: {p.reason}</div>{/if}
						{#each [['newer', p.newer], ['older', p.older]] as const as [label, s] (label)}
							{@const notice = noticeOf(s)}
							<div class="pl-3 border-l border-white/10 space-y-0.5 [overflow-wrap:anywhere]">
								<!-- The side's letter beside its name (SMD-5237): the reason above is the judge's or the writer's, who was asked about THOUGHT A, the older, and THOUGHT B. -->
								<div class="text-text-muted">{sideNamed(label)}{p.stands === label ? ' — stands' : ''} · {s.created_at ? when(s.created_at) : 'undated'}{s.edited ? ' · edited since judged' : ''}</div>
								{#if notice}<div class="text-amber-300" role="note">{notice}</div>{/if}
								<a class="hover:text-primary-light" href="{base}/thoughts/{s.id}">{s.line}</a>
								{#if by(s)}<div class="text-xs text-text-muted">By: {by(s)}</div>{/if}
								{#if s.supersededBy}<div class="text-xs text-text-muted font-mono">superseded by {s.supersededBy}</div>{/if}
							</div>
						{/each}
						<div class="text-xs text-text-muted [overflow-wrap:anywhere]">
							Proposal <span class="font-mono">{p.id}</span> — judged by {p.judgeKey} {when(p.judgedAt)} · {p.status}{p.reviewedAt ? ` ${when(p.reviewedAt)}` : ''}{p.reviewNote ? `: ${p.reviewNote}` : ''}
						</div>
						{#if data.reviewersRead && decided(p)}<div class="text-xs text-text-muted [overflow-wrap:anywhere]" data-testid="decided-by">Decided by {p.decidedBy}</div>{/if}
						{#if refused}
							<!-- Before the form, so the words are read before its buttons, "Accept anyway" among them (SMD-5414), and
							     described on them too, so a reader Tabbing back to them hears why (review pass 3). -->
							<p class="text-sm text-amber-300 [overflow-wrap:anywhere]" role="alert" data-testid="review-error" id="refusal-{p.id}">{refused.error}</p>
						{/if}
						{#if data.canReview}
							<!-- One form, a button per decision (SMD-3322 PR 4): the clicked button's formaction, the page's filters in it,
							     and, on an undirected verdict, its side. -->
							<form method="POST" class="flex flex-wrap gap-2 items-end" data-testid="review" aria-label="Decide proposal {p.id}">
								<!-- The form's default button, disabled: Enter in the note submits nothing, where it clicked the first
								     button, Accept, writing a pointer under a note typed for a reject (review pass 1). -->
								<button type="submit" disabled hidden aria-hidden="true" tabindex="-1"></button>
								<input type="hidden" name="id" value={p.id} />
								<!-- The note before the decisions, so the keyboard's order is type, then decide (review pass 3). -->
								<label class="flex flex-col gap-1 text-xs grow">Note (optional)
									<input name="note" maxlength="2000" class="field" value={refused?.note ?? ''} />
								</label>
								{#if p.status !== 'accepted'}
									{#if p.undirected}
										<button type="submit" formaction={actionOf('accept')} name="direction" value="newer" class="button text-xs" aria-label="Accept: newer stands, proposal {short(p.id)}" aria-describedby={refused ? `refusal-${p.id}` : undefined}>Accept: newer stands</button>
										<button type="submit" formaction={actionOf('accept')} name="direction" value="older" class="button text-xs" aria-label="Accept: older stands, proposal {short(p.id)}" aria-describedby={refused ? `refusal-${p.id}` : undefined}>Accept: older stands</button>
									{:else}
										<button type="submit" formaction={actionOf('accept')} class="button text-xs" aria-label="Accept, proposal {short(p.id)}" aria-describedby={refused ? `refusal-${p.id}` : undefined}>Accept</button>
									{/if}
								{/if}
								<button type="submit" formaction={actionOf('reject')} class="button text-xs" aria-label="{rejectWords(p)}, proposal {short(p.id)}" aria-describedby={refused ? `refusal-${p.id}` : undefined}>{rejectWords(p)}</button>
								<!-- After a refusal force waives, where the row still takes an accept (SMD-5414): the same form, so the note
								     as its field holds it now, and force by the button's own name. Its value is the side the refused accept
								     named, where it named one (an undirected verdict's), which the button's words say; `1` where it named none. -->
								{#if refused?.forceable && p.status !== 'accepted'}<button type="submit" formaction={actionOf('accept')} name="force" value={refused.direction ?? '1'} class="button text-xs" data-testid="anyway" aria-label="Accept anyway{anywaySide(refused)}, proposal {short(p.id)}" aria-describedby="refusal-{p.id}">Accept anyway{anywaySide(refused)}</button>{/if}
							</form>
						{/if}
					</li>
				{/each}
			</ol>
		{/if}
		{#if data.next || data.first}
			<!-- SMD-3303: as the settled parts' pager, a link each: the address changes, so the page is read again. -->
			<nav class="flex flex-wrap gap-4 text-sm" aria-label="Pages" data-testid="pages">
				{#if data.first}<a href={data.first} class="hover:text-primary-light underline" data-testid="first">First page</a>{/if}
				{#if data.next}<a href={data.next} rel="next" class="hover:text-primary-light underline" data-testid="next">Next page</a><span class="text-text-muted" data-testid="remaining">{data.remaining.toLocaleString('en-US')} more follow{data.remaining === 1 ? 's' : ''}</span>{/if}
			</nav>
		{/if}
	</div>
</section>
