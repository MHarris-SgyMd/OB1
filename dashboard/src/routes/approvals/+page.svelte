<script lang="ts">
	import { base } from '$app/paths';
	import { DEFAULT_POLICY, POLICY_MAX, REASONS_MAX } from '$lib/approvals';
	import type { ActionData, PageData } from './$types';

	// The page is markup and its labels. Every sentence about an approval's state, the copy's words, what a decision
	// that landed says and what a refusal says are $lib/approvals's; test-approvals-page.ts renders this file and holds
	// what it prints. A text another wrote (a decider's name, a policy, reasons) comes on one line, cleaned; the copy's
	// title and description are printed as text, never as markup, with each character a reader cannot see marked.
	let { data, form }: { data: PageData; form: ActionData } = $props();
	const view = $derived(data.view);
</script>

<svelte:head><title>Approvals · Daemonic Brain</title></svelte:head>

<section class="space-y-6">
	<h1 class="text-xl font-semibold">Approvals</h1>
	<p class="text-sm text-text-muted">
		The agent runner takes a ticket only on a live approval in the brain, by an operator key, whose text Linear still holds (SMD-5000).
		This page reads the brain alone: not Linear, and not the runner’s run records.
	</p>

	{#if data.done}
		<p class="text-sm" role="status" data-testid="done">{data.done}</p>
	{/if}
	{#if form?.error}
		<p class="text-sm text-amber-300 [overflow-wrap:anywhere]" role="alert" data-testid="error">{form.error}</p>
	{/if}

	<form method="GET" action="{base}/approvals" class="bg-bg-card border border-white/10 rounded-xl p-5 flex flex-wrap gap-3 text-sm items-end" data-testid="ticket-form">
		<label class="flex flex-col gap-1">Ticket
			<input name="ticket" value={view.kind === 'ticket' ? view.ticket : ''} placeholder="SMD-5658" class="input font-mono" autocomplete="off" spellcheck="false" />
		</label>
		<button type="submit" class="button">Open</button>
		{#if view.kind !== 'list'}<a href="{base}/approvals" class="underline hover:text-primary-light" data-testid="all">Every open approval</a>{/if}
	</form>

	{#if view.kind === 'bad'}
		<p class="text-sm text-amber-300" data-testid="bad">{view.words}</p>
	{:else if view.kind === 'list'}
		{#if view.rows.length === 0}
			<p class="text-sm text-text-muted" data-testid="empty">{view.later ? 'No more open approvals.' : 'No ticket holds an open approval.'}</p>
		{:else}
			<ol class="space-y-3" data-testid="approvals" data-sveltekit-preload-data="off">
				{#each view.rows as a (a.id)}
					<li class="bg-bg-card border border-white/10 rounded-xl p-4 text-sm space-y-1" data-testid="approval" data-state={a.state}>
						<div><a href={a.href} class="font-mono underline hover:text-primary-light" data-testid="ticket">{a.ticket}</a> · approved {a.approvedAt}</div>
						<div class="[overflow-wrap:anywhere]" data-testid="decider">By {a.decider}{#if a.policy !== null}, under the policy “{a.policy}”{/if}</div>
						{#if a.reasons !== null}<div class="text-text-muted [overflow-wrap:anywhere]" data-testid="reasons">{a.reasons}</div>{/if}
						<div data-testid="state">{a.stateWords}</div>
					</li>
				{/each}
			</ol>
		{/if}
		{#if view.cut}
			<p class="text-sm text-amber-300" data-testid="cut">More open approvals follow, and the brain gave no cursor to read them by: this list is not whole.</p>
		{/if}
		{#if view.next || view.first}
			<nav class="flex gap-4 text-sm" aria-label="Pages">
				{#if view.first}<a href={view.first} class="underline hover:text-primary-light" data-testid="first">First page</a>{/if}
				{#if view.next}<a href={view.next} class="underline hover:text-primary-light" data-testid="next">Next</a>{/if}
			</nav>
		{/if}
	{:else}
		<h2 class="text-lg font-semibold font-mono" data-testid="heading">{view.ticket}</h2>
		{#if view.copy.ok}
			<div class="bg-bg-card border border-white/10 rounded-xl p-5 space-y-3 text-sm" data-testid="copy">
				<p class="text-text-muted" data-testid="copy-times">
					The brain’s copy, as board-sync copied it at {view.copy.copiedAt}{#if view.copy.linearUpdatedAt}, of the ticket as Linear held it at {view.copy.linearUpdatedAt}{:else}; the copy holds no time of Linear’s{/if}.
					If Linear shows the ticket updated later than that, board-sync has not copied the edit yet: approve after its next pass, or the runner finds the approval’s text gone from Linear.
				</p>
				{#if view.copy.hidden > 0}
					<p class="text-amber-300" data-testid="copy-hidden">This text holds {view.copy.hidden} character{view.copy.hidden === 1 ? '' : 's'} a reader cannot see, each shown where it stands as &lt;U+…&gt;. An approval is of the text as it is, those included.</p>
				{/if}
				<div class="font-semibold whitespace-pre-wrap [overflow-wrap:anywhere]" data-testid="copy-title">{view.copy.title}</div>
				{#if view.copy.description === null}
					<p class="text-text-muted" data-testid="copy-no-description">No description.</p>
				{:else}
					<!-- A div, not a pre: an HTML parser drops a pre's first newline, and the text is shown as it is hashed. -->
					<div class="whitespace-pre-wrap [overflow-wrap:anywhere]" data-testid="copy-description">{view.copy.description}</div>
				{/if}
			</div>
			{#if data.canApprove}
				<form method="POST" action="?/approve&ticket={encodeURIComponent(view.ticket)}" class="bg-bg-card border border-white/10 rounded-xl p-5 grid gap-3 text-sm" data-testid="approve">
					<input type="hidden" name="ticket" value={view.ticket} />
					<input type="hidden" name="title_sha256" value={view.copy.titleSha256} />
					<input type="hidden" name="description_sha256" value={view.copy.descriptionSha256} />
					<label class="flex flex-col gap-1">Policy
						<input name="policy" maxlength={POLICY_MAX} value={form?.ticket === view.ticket ? form.policy : ''} placeholder={DEFAULT_POLICY} class="input" />
					</label>
					<label class="flex flex-col gap-1">Reasons
						<textarea name="reasons" maxlength={REASONS_MAX} rows="2" class="input">{form?.ticket === view.ticket ? form.reasons : ''}</textarea>
					</label>
					<p class="text-text-muted" data-testid="reasons-note">{data.reasonsNote}</p>
					<div><button type="submit" class="button">Approve this text</button></div>
				</form>
			{/if}
		{:else}
			<p class="text-sm text-amber-300" data-testid="copy-problem">{view.copy.words}</p>
		{/if}
		{#if !data.canApprove}
			<p class="text-sm text-text-muted" data-testid="read-only">This session’s key cannot approve: approving is an operator key’s, or one the operator named a decider, through a session that may write.</p>
		{/if}

		<h3 class="font-semibold">History</h3>
		{#if view.history.length === 0}
			<p class="text-sm text-text-muted" data-testid="history-empty">No approval of this ticket.</p>
		{:else}
			<ol class="space-y-3" data-testid="history">
				{#each view.history as a (a.id)}
					<li class="bg-bg-card border border-white/10 rounded-xl p-4 text-sm space-y-1" data-testid="approval" data-state={a.state}>
						<div>Approved {a.approvedAt}</div>
						<div class="[overflow-wrap:anywhere]" data-testid="decider">By {a.decider}{#if a.policy !== null}, under the policy “{a.policy}”{/if}</div>
						{#if a.reasons !== null}<div class="text-text-muted [overflow-wrap:anywhere]" data-testid="reasons">{a.reasons}</div>{/if}
						<div data-testid="state">{a.stateWords}</div>
					</li>
				{/each}
			</ol>
			{#if view.closedMore > 0}<p class="text-sm text-text-muted" data-testid="closed-more">{view.closedMore} older closed approval{view.closedMore === 1 ? '' : 's'} not shown.</p>{/if}
		{/if}
		{#if data.canWithdraw && view.open > 0}
			<form method="POST" action="?/withdraw&ticket={encodeURIComponent(view.ticket)}" class="text-sm" data-testid="withdraw">
				<input type="hidden" name="ticket" value={view.ticket} />
				<button type="submit" class="button">Withdraw</button>
				<span class="text-text-muted">An operator key withdraws every open approval of the ticket; any other key its own.</span>
			</form>
		{/if}
	{/if}
</section>
