# What matters: priority as a statement any key makes about any item, composed into an order a read can explain (SMD-3661)

An architecture decision record. **Proposed and accepted by the maintainer on 2026-11-02.** Two rows were changed from the draft: row 3's scale gained a sixth point, 5 critical, and row 8 retires the vendored `importance` rather than mapping it. A review the same day corrected three rules inside rows 2 and 5, and the maintainer confirmed them: the maker is the key, inheritance only raises, and a level-0 item takes no urgency. The maintainer also made overdue a +3 urgency term in place of a group of its own. It answers the questions SMD-3660's pieces share: what a priority is, which items carry one, one scale for every source, whose statement wins, and how a declared level, a deadline and an item's dependencies combine into one order. Nothing here is built. "Order" maps each decision to the ticket that builds it.

## Terms

- **Item:** anything a priority can be stated about. In this record that is a thought, a ticket, an entity or an open item (decision 1).
- **Assertion:** one statement that an item matters at some level, optionally with a due time, a start time and a reason, made by one key at one time (decision 2).
- **Level:** a point on the brain's one scale (decision 3). **Unknown:** no assertion counts for the item. That is not the same as Low.
- **Tier:** the rank of an assertion's maker when assertions disagree (decision 4).
- **Effective priority:** the order a read uses. It combines the winning level with the item's urgency and its structure, and every term is named (decision 5).
- **Source:** a system whose own priority field reaches the brain: Linear through board-sync, a plugin's table, a markdown note's frontmatter.

## Why

Asked "what is the highest-value unstarted issue?" on 2026-11-02, stable and canary both answered SMD-1853. It's a tracking parent with no code of its own, and it ranked first because its title matched the question's words. The live board's answer was SMD-2908 (High, and a v2.0.0 rider due before the 11-03 cut). Neither brain surfaced it. On 2026-10-14 the same question got SMD-2540 when the board said SMD-2888. Search ranks by meaning, and "what matters" isn't a meaning.

The brain has priority data, in four shapes, and no read ranks by any of them:

- **Linear's priority**, copied into `metadata.priority` as Linear's label by board-sync (`db/ingest-linear.ts:111`). Linear's due date isn't fetched (`ISSUE_FIELDS`, `:75`).
- **Upstream's `importance`**, a native column that `schemas/enhanced-thoughts` adds (`SMALLINT DEFAULT 3`, 1–5) or a metadata key. Vendored code writes it: the consolidation workers' model on 0–6 did (`integrations/consolidation-workers/_shared/config.ts:106-108`) until SMD-3319 ported them to `db/` scripts that write none, thought-enrichment's model on 1–5 (smart-ingest's did too until SMD-2690; its plugin keeps the extracted importance on its own items, not the thought), and constants in two importers (x-twitter's 2, grok's 3). In Daemonic Brain, `db/weekly-digest.ts` reads it, from any row, whoever wrote it (SMD-2653). Vendored recipes read it too: lint-sweep's views (`recipes/lint-sweep/views.sql` and the recipes group's grants in `db/config.mjs`; its script read it until `db/lint-sweep.ts`, SMD-3318) and brain-health-monitoring (`ops-views.sql:41`). Nothing in Daemonic Brain's core writes it.
- **home-maintenance's own columns**, `priority` (low/medium/high/urgent) and `next_due` (`plugins/home-maintenance/migrations/001_home_maintenance.sql:29-30`). Nothing outside the plugin reads them. family-calendar keeps its deadlines the same way.
- **Action items**, `metadata.action_items`, a list of strings the metadata extractor writes (`server-portable/metadata.ts`). An action item has no identity or status, so none of them ever closes.

What the brain does rank by is lifecycle: `node_state` (058, 068) knows, per thought, whether it or the ticket it carries is open, blocked or superseded. SMD-2074 built it for ranking thoughts and left "which ticket do I start" to Linear: "partly duplicative of what Linear already does natively". That holds for one team's backlog. It doesn't hold for a brain's general case: a bill due Friday, a passport renewal, a commitment from a meeting, something the operator said matters. No tracker holds those items. Different makers at different trust state them, and they matter by date and by what depends on them.

## Measured

### Stable, 2026-11-02 (read-only counts on `open-brain-postgres-1`)

| What | Count |
| --- | --- |
| Thoughts | 2,928 |
| Ticket rows carrying `metadata.priority` (one per issue; = `ob1_ticket_head` rows) | 975 |
| ... unstarted (backlog, unstarted, triage): High / Medium / Low / Urgent | 4 / 150 / 248 / 0 |
| ... started: High / Medium / Low | 1 / 32 / 10 |
| ... closed (completed, canceled, duplicate) | 530 (3 of them "No priority") |
| Thoughts carrying `metadata.importance` | 0 |
| Thoughts carrying action items / action items in all | 1,282 / 5,067 |
| ... not from Linear: thoughts / action items | 595 / 2,461 |
| Thoughts carrying `dates_mentioned` | 2,453 |

So on the dogfood brain the only stated priorities are Linear's. `importance` is absent: stable runs none of the vendored code that writes it. Outside Linear, the general case's open work is 2,461 action items in 595 thoughts, none of which can close (the other 2,610 sit on ticket rows Linear already tracks), and 2,453 thoughts name dates that nothing reads as deadlines.

### The filter that works today

`search_thoughts` with `filter: {"status_type":"backlog","priority":"High"}` on board-sync's rows returned exactly the four High Backlog Open Brain tickets on 2026-11-02. It narrows the set, and inside it the order is still by meaning: SMD-2908 came 4th of 4, at 28% similarity.

### Defaults that look like statements

- **The vendored workers** stored the first value present until SMD-3319 ported them (their rows keep it): the caller's number, else 4 for a structured capture, else the model's 0–5, else the default 3 (`integrations/consolidation-workers/_shared/helpers.ts:679`; `config.ts:42`, `:62`). A stored 3 or 4 can't be told apart from a default.
- **home-maintenance's** `priority` defaults to `medium` (`001_home_maintenance.sql:30`).
- **`schemas/enhanced-thoughts`'** `importance` column defaults to 3, and two importers write a constant (x-twitter 2, grok 3), so every row they write carries the same value whatever its content.

A source's default says nothing about the item, so decision 3 treats it as unknown.

## The decision

| # | Decision | Status | Instead of |
| --- | --- | --- | --- |
| 1 | **An item is a typed reference, `(kind, key)`**, with kinds `thought` (its id), `ticket` (its issue key, normalised as `work_claims.issue` is, 115), `entity` (its `ob1_entities` id) and `item` (an open item's id, SMD-3665). The write function checks that the item exists. There is no registry table and no foreign key. A plugin's row is not a kind: the plugin's item enters as an open item that names its row (decision 8). | Accepted (2026-11-02) | A node registry every item must enter first; a priority column on each table |
| 2 | **An assertion is an event:** kind and key, level, `due_at`, `not_before`, `due_ref` (another item whose due time it takes), reason, an `inferred` flag, the maker (stamped from `ob1.actor`, never from the call), and a valid window. **The maker is the key** (its agent id, else its name). The key's kind and trust are stamped on each assertion as they stood when it was written, and they set that assertion's tier, but they don't make a different maker. It is kept in an append-only table whose rows never change except to close their window. A new assertion by the same key on the same item closes that key's earlier one, whatever tier either was written at (a key reclassified since can still replace its own statement), and a clear closes it with none after. A ticket and its own rows are one item here, as in the read: a key's statement on either closes its statement on the other, and a clear on either closes both (SMD-4127, migration 133); the reply names every statement it closed and the item asked (SMD-4238, migration 138). Deleting a thought or an entity closes its statements with a reason of their own, `deleted`, and merging an entity restates the loser's on the survivor (SMD-3711, migration 136). Extraction's pruning spares an entity with an open statement, or one an open statement takes its due time from, which stays in the graph until those statements are cleared (a forgetting still takes it), and a merge, the retype gate's included, also restates each statement whose due reference names the loser to name the survivor (SMD-4241, migration 141). A projection holds each item's open assertions and its winner, kept current in the write's own transaction, with a drift check and a rebuild (068's pattern). The projection stays per exact `(kind, key)`, so for a ticket's pool it is internal: the reads compute the pool's winner (SMD-4127). | Accepted (2026-11-02) | Rows in `thought_audit` (the items aren't all thoughts); a mutable column; one current value with no maker |
| 3 | **One scale of six points plus unknown:** 0 none ("doesn't matter"), 1 low, 2 medium, 3 high, 4 urgent, 5 critical. **Unknown** (no assertion counts) is not low. **A source's default is not a statement:** a mapped value equal to the source's default, where the source can't tell a choice from a default, maps to unknown. The mapping table is below. | Decided (maintainer, 2026-11-02): six points, 5 critical, against the draft's five | The draft's five points (0–4, urgent at the top); upstream's 0–6 as the scale; Linear's five labels with "No priority" as low; a continuous score |
| 4 | **Whose statement wins, by tier, then newest within a tier:** (1) **operator**, an assertion at operator trust; (2) **source**, a key the operator has declared a priority source; (3) **agent**, an assertion at agent trust; (4) **inferred**, any assertion flagged inferred, and any assertion at ingested trust from an undeclared key. Every read lists the assertions it didn't pick. A maker may lower its own tier (flag `inferred`), never raise it, as 046's trust is a ceiling. | Decided (maintainer, 2026-11-02) | Newest wins whoever made it; the source of record always wins; an average |
| 5 | **The effective priority adds named terms in level units:** the winning level (unknown counts as 2 for ordering and is shown as unknown), or an **inherited** level, plus **urgency** from the due time, plus **unblocks**. **Overdue** is the largest urgency term, shown as a state of its own, not a group sorted ahead of the rest (+3 as decided on 11-02; +0.6 since SMD-4177's amendment, below). An item whose winning level is 0 takes no urgency term at all: a due time can't make it matter. An item whose `not_before` is in the future isn't startable. Inferred assertions count only once SMD-3670's agreement clears its bar. The weights are settings with defaults (below), tuned by SMD-3662's eval. Every read reports each item's terms. There is no model call in any read. **Amended (SMD-4177): level first.** The terms after the level are scaled to add at most 0.8 under the default weights (soon 0.4, week 0.2, overdue 0.6, unblocks 0.1 or 0.2), so they order items of one level and never lift an item past the next. A read's own weights may still make them cross a level. | Decided (maintainer, 2026-11-02), unknown as medium for ordering included; review corrections confirmed and overdue made a +3 term the same day. Amended by the maintainer on 2026-11-09 (SMD-4177, migration 127): level first, after both priority reads stopped at top-1 on 2 of 7 with an overdue unknown above an Urgent ticket | A lexicographic order (level, then due, then unblocks), where a Medium due tomorrow never passes a High with no date (declined 11-02; SMD-4177 adopts it in effect, keeping the terms as numbers; since SMD-4594 the agenda's own order is a chain of keys compared in turn, the scores unchanged beside it); overdue items as a group ahead of the rest (the draft), where an overdue Low passed a Critical; one opaque score; a model ranking the list |
| 6 | **The brain never sets a priority by itself.** The extractor (SMD-3670) and sleep (SMD-3671) write tier-4 inferred assertions or findings. Accepting a finding makes the operator's own assertion. Since migration 142 sleep's findings are stale, overdue, disagreeing and settled statements, in `priority_findings`, listed by `list_priority_findings` and decided by an operator key through `review_priority_finding`, both over REST and MCP (SMD-3671 PR 2). Every read that shows a priority (search, fetch, the lists, the agenda and `plan_context`'s board) marks an item with a pending stale finding "stated N days ago, unreviewed", N from the newest of the finding's statements, which it names (the maintainer, 2026-11-18; SMD-3671 PR 3, no migration); a level read from an open item or inherited marks its source. It is a mark, never a weight: no order, rank or filter reads it. It goes when the finding is accepted, rejected or mooted, lags the scan, which runs at most every six hours, and with sleep off nothing is marked. Since migration 172 (SMD-5390) a fifth kind, **override**: on an unsettled item whose winner is the source's statement, an agent-tier key's newest statement at another level, by any amount (one level is enough, against `disagree`'s two). Inferred statements raise none, and nor does an item the operator has stated on, whose winner is then the operator's. Sleep's scan finds it and keeps it current, and the writers open it too: `set_priority` opens or refreshes it at once and its reply names it (`overrideFinding`), and a statement or a clear that ends the condition moots it; one that brings it back within the window reopens that finding, the same one. The operator accepts it by stating the level, or rejects it; either holds it back for the finding's window, or until a level changes (an agent's new level, another agent, or the source's new level), and a `disagree` finding may follow an accept (decision 9). 136's delete trigger and 141's entity merge close or move agent statements without the step, so a pending override they end or move waits for the next scan (at most six hours). Every read that marks an item unreviewed marks a pending override finding too, in the same read (the maintainer, 2026-12-16; SMD-5390 PR 2, no migration): `override pending: "claude-code" says medium (2), the source's high (3) wins until an operator decides (review_priority_finding)`, a level's source's on it as well; a mark, never a weight. | Accepted (2026-11-02): follows SMD-2682's gate (the brain notices and tells; a person acts) | Sleep adjusting levels it judges stale |
| 7 | **A received thought's priority never ranks a local item.** A federated channel's assertion is stored at most at tier 4, and only about the received item itself. | Accepted (2026-11-02): follows SMD-3274 | Priorities shared across federated brains |
| 8 | **The old shapes:** `metadata.priority` stays as data that board-sync keeps writing, so today's filter keeps working, and reads use assertions. board-sync also asserts Linear's priority and due date at the source tier. **The vendored `importance` is retired.** No read uses it and nothing maps it. `weekly-digest.ts` stops reading it (the native column and the metadata key), which closes SMD-2653, and once SMD-3667 lands the digest reads the effective priority (SMD-3667 added the read; since SMD-4112 the digest takes each day and writer's share what matters most first). The vendored workers may still write the key, as data no read trusts. **A plugin keeps its own table** (SMD-1920's decision): it states a priority through `ctx.call("set_priority", …)` as its caller, on the open item its row is represented by. | Decided (maintainer, 2026-11-02): `importance` retired, against the draft | Mapping `importance` at tier 4 with its defaults as unknown (the draft); retiring `metadata.priority`; plugins writing assertions into the core's tables |
| 9 | **SMD-2074's scope is widened:** ranking tickets is in scope, as one kind of item among four. Linear stays the record of its own tickets' priority, and the brain never writes a priority back to Linear. An operator's assertion that differs from Linear's is the brain's own statement, and sleep reports the disagreement (SMD-3671). | Decided (maintainer, 2026-11-02) | Leaving tickets to Linear (SMD-2074 as written); syncing priorities both ways |
| 10 | **Who may assert:** a read key may not. A capture-only key may assert only on items it wrote, and never on a ticket, as it may not state a ticket's status (SMD-2617, change record 272). A write key may assert on any item. A key whose kind is `ingested` asserts at tier 4 unless declared a source. Declaring a key a priority source is operator-only, beside `set_agent_kind`. | Accepted (2026-11-02) | Priority as a free metadata key any writer sets (today) |

### The scale's mapping

| Source | 0 none | 1 low | 2 medium | 3 high | 4 urgent | 5 critical | Unknown |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Linear (`priorityLabel`) | – | Low | Medium | High | Urgent | – | No priority |
| home-maintenance `priority` | – | low | medium, when chosen | high | urgent | – | medium, the column's default, unless the plugin records that someone chose it |
| GitHub-style labels | – | P3 | P2 | P1 | – | P0 | none |
| Frontmatter `priority:` | `none` | `low` | `medium` | `high` | `urgent` | `critical` | absent; any other value (kept raw in the item) |

A source added later states its mapping and its default in SMD-3666's table, with a test row each: `server-portable/priority-scale.ts`, read by the ingestion pipeline, board-sync and the plugins, and held row by row by `bun db/ingest-records.ts --self-check`. Upstream's `importance` has no row: it is retired (decision 8). The draft would have mapped it, with a stored 3 or 4 as unknown, since either can be a default ("Defaults that look like statements").

### The composition's starting weights

| Term | Rule | Default |
| --- | --- | --- |
| Level | The winning assertion's level; unknown counts as 2 for ordering | 0–5 |
| From its open items | A thought that is no ticket's row, with no level of its own: the highest level counted on the open items opened from it, with no hop discount, since the item is its own to-do; and with no due time of its own, the soonest of theirs, an item at level 0 passing none. Only an open item counts (a proposed, done or dropped one gives nothing), and only its own counted level and due time, never what it inherits from the thought. Named `from_items`, with the item (SMD-4149, the maintainer, 2026-11-09; migration 125). It comes before Inherited: a level stated on what the note serves is one hop off, its items' is not. | no discount |
| Inherited | With no level of its own: the highest effective level among the items it serves (its parent ticket, each ticket a thought is about (migration 135: a thought may hold up to three subjects, and serves every ticket among them unless its metadata files it under one), an open item's origin thought; the spec it names once SMD-2683 adds one), minus 1 a hop, at most 2 hops. A served item's effective level is its stated level when it states one, so the walk goes past it only when it states none, and a settled served item passes nothing down (SMD-3667's review, maintainer 2026-11-06). It counts only where it is above unknown's 2, so linking an item to what it serves never lowers it. A stated level always beats it. A ticket and its own rows are one item: a row, read as a thought, reads as its ticket, and the statements on the ticket and its rows compete as one pool by decision 4's rule, each maker's newest alone (116's writers closing across them is SMD-4127). | −1 per hop |
| Urgency | From the winning `due_at`, or else `due_ref`'s: the referenced item's own winning `due_at` (else, for an open item, its own `due_at`; a referenced item since settled keeps its date), one hop only (its `due_ref` is not followed, and an item may not name itself); with neither, an open item's own `due_at`. Due by the end of tomorrow, or by the end of the seventh day, counted in calendar days in UTC: since SMD-3778 a bare date is due by the end of that day, so "tomorrow" is 24 to 48 hours away and a window in hours would miss it. Not for an item at level 0, nor a settled one. | +0.4, +0.2 (+2, +1 before SMD-4177) |
| Overdue | Its due time come, still open: in place of the urgency term above, and shown as overdue. Not for an item at level 0. | +0.6 (+3 before SMD-4177) |
| Unblocks | Open items it blocks through active `blocks` / `blocked_by` links, transitively to depth 3: at least 1, or at least 3. A blocker that is closed blocks nothing, and a closed item is neither counted nor walked through. The term stops at 3, 122's step, kept by SMD-4264 (the maintainer, 2026-11-12): it scores whether an item gates other work, so no score grows with the board, and the count itself, to `cap` (50 by default), orders a tie on the agenda instead, below 3 as above it. | +0.1, +0.2 (+0.5, +1 before SMD-4177) |
| Inferred | A tier-4 statement (decision 4's inferred tier) isn't counted until SMD-3670's agreement clears its bar: the read lists it as passed over. Since SMD-3670 PR 1, a capture on a brain with `OB1_INFER_PRIORITY` on states one from its text: on the items the capture proposed, else on the thought, at most High, each half resting on a phrase the text holds. | off |
| Not before | Before `not_before` the item isn't startable: the agenda leaves it out, and search doesn't change | – |

SMD-3667 built this table as `effective_priority`'s weights (migration 122; SMD-4149 added From its open items in 125; since migration 128 the defaults are one function, `ob1_priority_defaults()`, and their largest sum `ob1_priority_span()`, SMD-4194; since migration 132 the brain's own are `ob1_priority_builtin()`, under the operator's setting, SMD-4193), each a setting a read overrides by name (`unknown`, `hop`, `hops`, `soon`, `soon_days`, `week`, `week_days`, `overdue`, `unblocks_one`, `unblocks_many`, `unblocks_many_at`, `depth`, `cap`, `count_inferred`).

**Level first (SMD-4177, the maintainer, 2026-11-09; migration 127).** An item's level decides its place: stated, read from its open items, inherited, or unknown's 2. Urgency, overdue and what it unblocks order items of one level and never lift an item past the next. They are 122's terms scaled by 0.2, so together they add at most 0.8 (overdue 0.6 + unblocks_many 0.2), and items of one level keep 122's order. A read can still pass 122's full-level weights by name. Since SMD-4193 PR 1 (the maintainer, 2026-11-10; migration 131) that is any caller of the agenda (MCP `agenda`'s `weights`, `GET /v1/agenda`'s `weights[name]=value`) or of `search_thoughts` beside `priority_weight` or `min_priority`, whose blend then divides by the span of those weights (`ob1_priority_span(weights)`), as well as SQL and the store. The weights hold for that call alone, and the answer names them. Since SMD-4193 PR 2 (the maintainer, 2026-11-11; migration 132) the operator sets the defaults every read takes, overriding the built-in weights by name: an operator key alone, through `set_priority_weights` (MCP, or `POST /v1/priority-weights`), `{}` clearing them; a call's own weights still override them. A setting is checked when written, kept as history when replaced, and shown by `brain_info`. One stored anyway that the check refuses fails the agenda and every ranked search, naming it, rather than order them by other weights; a search's priority labels and `plan_context`'s board then say only that they were not read. The built-in weights change only by a migration.

Why: under 122's weights an overdue note with no stated level (2 + 3 = 5) outranked an Urgent ticket that unblocks another (4 + 0.5), and an open item left overdue and never closed outranked every stated level below Critical for good. On SMD-3662's seeded set the operator's gold puts the Urgent ticket first, and both priority reads stopped at top-1 on 2 of 7.

On 2026-11-02's board SMD-2908 still comes first among the four Highs: 3 for High, plus 0.4 for urgency, if its `due_ref` names the v2.0.0 release and the release's due date is 11-03. A Medium bill due tomorrow (2.4) now stays below a High project with no date (3); under 122's weights (2 + 2) it passed it. An overdue Low (1.6) and an overdue Medium (2.6) both stay below a High with no date, and an overdue Medium no longer ties a Critical.

## The shape

### A statement over MCP

An operator in Claude Desktop says "the passport renewal is urgent, it's due March 1". The client calls `set_priority({kind: "item", key: <the renewal's id>}, 4, due_at: "2027-03-01")` (SMD-3664). The write function stamps the maker from the key and writes the assertion. The tier follows decision 4: source if the operator declared the key a priority source, else operator or agent from the key's trust, the same rule as `said_by` everywhere (SMD-1726). The function then closes this maker's earlier assertion on the item, if any, and updates the projection. `priority_history` returns both rows.

### A source

board-sync reads `priorityLabel` and `dueDate` for each ticket and asserts on `{kind: "ticket", key: "SMD-2908"}` at the source tier, because the operator declared board-sync a priority source. When the label changes in Linear, the next pass's assertion closes the last one. `metadata.priority` is still written as before.

### A plugin

home-maintenance's `maintenance_tasks` row becomes an open item when it's created (SMD-3665). A priority set through the plugin's own tool calls `ctx.call("set_priority", …)` as the tool's caller, so the tier is the caller's. A plugin hook runs as `hook:<plugin>`, a capture-scoped principal, so it may assert only on items it wrote.

### A read

`effective_priority(items, weights, now)` (SMD-3667, migration 122) returns, for each item, `effective`, its terms, `urgency`, `overdue`, `unblocks` and `inherited_from`. It is a read of its own beside `priority_of`, not new columns on `node_state` (the maintainer's call of 2026-11-05: `node_state` covers thoughts alone, and reshaping it would drop and recreate it under the reads built on it). Every term is computed when it's read. Search blends it in through `priority_weight` and filters through `min_priority` (SMD-3668). It does so over a window of the hybrid's matches, min(100, 4 × limit) as `prefer_current`'s is, with one read of the window's own thoughts. Each match reads its own effective priority, by the weights table's inheritance, never a ticket it only mentions. Every search, list and fetch result also carries a label: the known priorities of itself and of the tickets it is filed under or names, with their terms, from one read of the page (a ranked search's reusing its window's answers); a mention is labelled though it never ranks, and a settled item keeps its level and is said settled. `agenda` orders open, startable, unclaimed items by it (SMD-3669), leaving started tickets out unless asked (SMD-4162, migration 124). Each of these names the terms, the winning assertion and the ones it passed over. The weekly digest (`db/weekly-digest.ts`, SMD-4112) reads its window's thoughts and takes each day and writer's share what matters most first (open work before closed, then by this read), a turn at a time, so a key stating Urgent on all its own captures still gets one row per day per turn (the maintainer, 2026-11-11). It lists its picks what matters most first, each prompt row saying why it matters; a brain before 122, or a read that fails, leaves the share by recency.

## Weighing what an item gates (SMD-4589)

**Decided by the maintainer on 2026-11-27, 2026-11-28 and 2026-11-29. The key is built (SMD-4594, migration 156, "As built" below), and so is the order over work that waits on the maintainer (SMD-4596, migration 159, "As built (SMD-4596)" below); nothing else is.** Until the other tickets under "The path" land, the rest behaves as the sections above say: the unblocks term counts in every score, and search's blend and the weekly digest read that score. This section records what was decided, what stands behind it, and what was tried and turned down.

### The case

On 2026-11-27 both dogfood brains listed SMD-2301 first of the Highs at 3.2, ahead of SMD-4573 and SMD-4574 at 3.1. SMD-2301 blocks three measurement spikes. SMD-4573 and SMD-4574 each block SMD-4087, the agent runner. All four blocked tickets were Medium with no due date, so the count decided: three against two. Nothing the brain held said the runner mattered more than the spikes. The unblocks term counts what an item blocks and never reads what those items are.

### The decisions

| # | Decision | Date |
| --- | --- | --- |
| D1 | **The runner is worth more than the three spikes.** It is stated where the brain can read it: SMD-4087 was raised to High. | 11-27 |
| D2 | **The key.** Among items of one level, an item is ordered by the highest level, then the soonest due time, among the open items it blocks, ahead of the count of them. What an item unblocks is weighed, not counted. | 11-27 |
| D3 | **This record's standing decisions are revisable where the target needs it,** level first (SMD-4177) and "no score moves" (SMD-4264) among them. A practice is judged against the read as it should be, not against the inputs today's board happens to hold: the board lacks dates, sizes and goal levels partly because nothing reads them. | 11-28 |
| D4 | **Three terms, each a different kind of fact.** *Priority* is how much an item matters. *Urgency* is when it must start. *Capability* is what the doers can do now, and what the item costs the scarce resource. Capability is not the worth of what an item enables: that is the level of what it gates, which is priority. | 11-28 |
| D5 | **"One level" in D2 means one score.** An item's own urgency is compared before the key, so a blocker's own due time outranks what it gates. | 11-28 |
| D6 | **The key is compared ahead of the unblocks step.** The 0.1 / 0.2 step stays and no score moves, so search's blend and the weekly digest are untouched. The cost is accepted: the agenda's list no longer follows its `effective` column, so a row the key moves must name the blocked item it read. | 11-28 |
| D7 | **A lift across levels stays in the target as a weight, off by default.** A blocker may take the level of what it gates only once the guards below hold and the eval has gold for it. | 11-28 |
| D8 | **The next release or goal will carry a due date,** as the trial of whether a date stated once on a goal is kept current. | 11-28 |
| D9 | **The scarce resource is the maintainer's review and merge time.** A size, where one is stated, estimates review cost. | 11-28 |
| D10 | **A goal is a parent ticket, a project or a capability record, by circumstance.** A read takes a goal's date or level from whichever carries it. | 11-28 |
| D11 | SMD-4086, SMD-4088 and SMD-4089 were raised to High: each blocks SMD-4087, and a blocker is not stated below what it blocks. | 11-28 |
| D12 | **A gated date that is near is urgency in the blocker's own score,** as the blocker's own due time would be, through the windows the score already has. It was decided for a ticket that directly blocks a dated one. Further back along a chain, whether the date itself is read or the start-by time worked back from it (the date less the chain) is not decided; at one link the two agree. The key (D2) is unchanged; the near date reaches the order ahead of it, through the score. For this one term it revises D6's "no score moves" and the Urgency row, whose borrowed due time needs a hand-set `due_ref` today where D12 reads it from the blocks link; it stays one hop unless the open point is decided otherwise. It reaches search's blend and the weekly digest. | 11-29 |
| D13 | **The lift becomes the default once its guards hold.** D7 kept it off by default; the gold for a Low blocker of a Critical ticket puts that blocker first, which only the lift gives. It ships off, and the PR that shows every guard holding turns it on. | 11-29 |
| D14 | **Sizes are included.** A ticket that is not typical states a size (small or large), by the agent that files or plans it, and the agenda reads it inside one score. Each stated size is still scored against the outcome. | 11-29 |

D5 and D6 together fix where the key sits. The agenda will compare, in order: the level plus the item's urgency, its own or (D12) from a near date on what it blocks; the item's own due time; the gated level; the gated due time, from the same blocked item; the unblocks step; the count; kind and key. The other reading of "one score", the key after the whole score with the step inside it, was run and leaves the case unchanged, since 3.2 against 3.1 is the step itself.

D12 came from the gold. Asked on 2026-11-28 to order a blocker of a Medium ticket due the next day and a blocker of an undated High, with no rule in view, the maintainer put the first ahead. D2's key reads the level before the date and gives the other order. Asked on 2026-11-29 how far a gated date should outrank a gated level, the maintainer chose urgency in the score over two forms that kept it an order key: a near date ahead of the level, and any date ahead of it. So a date far off lends no urgency: the gated level decides as D2 says, and the date only orders two blockers that gate the same level.

### The worked example

With D1 and D2 built as D5 and D6 place them, the case reads: SMD-4573 and SMD-4574 first, each saying it is ahead because it blocks SMD-4087, which is High (the built line is under "As built"), then SMD-2301. The scores stay 3.1, 3.1 and 3.2. Before D1 the key tied all three, and the count kept SMD-2301 first: the rule alone did not fix the case, the statement did. On both boards the key moves 30 of 564 startable tickets (read-only counts, stable 2026-11-27 and canary 2026-11-28, identical).

### As built (SMD-4594)

Migration 156 builds D2 as D5 and D6 place it. `ob1_gated_keys` reads, for each ticket on the agenda, the one open item behind it that states the highest level, and among those the soonest due time. The agenda orders by the level plus the urgency, the sooner own due time, that gated level, that gated due time, the score (which among such items differs by the unblocks step alone), the count, kind and key. Each row carries `gates`, the item read; `score_rank`, the place the score alone gave it; and `moved_by`, what put it above any row whose score's place is better: what it gates, its own due time, or both. That is worked out row against row over the whole list, since a row that passes one row and is passed by another keeps its place number. Over MCP the line says it: `ahead because it blocks "SMD-4087", high (3) (place 2 by score)`. No score moves.

The ticket left five points to the build. Each was settled as follows.

| Point | Settled as | Why |
| --- | --- | --- |
| Where the item's own due time sits | Before the key (the maintainer, confirmed 2026-11-29) | D5's words: a blocker's own due time outranks what it gates. It costs one change that involves no gated level: inside one urgency window a sooner own due time now also comes before the unblocks step, where the count's order compared the step first. So "with nothing gated the order is the count's" holds only where no two items are dated inside one window. The other placement, the key and the step before the own due time, keeps the count's order exactly and was turned down |
| The `due` order | The same chain, after its leading due keys | One rule for a tie under either order, as SMD-4264 left it |
| A level-0 item on the way | Walked through; it passes nothing itself | The count walks through it, and a key that stopped where the count goes on would name less than the count counts. Only a settled item stops the walk |
| A blocked item with no stated level | Passes nothing | The key weighs statements. The score still reads such an item as Medium, so a blocker of three unstated items ranks behind a blocker of one stated Low when all else ties. A level the blocked item only inherits, from its parent or the ticket it serves, is no statement on it and passes nothing either |
| A ring of blocks links | A ticket reads the best of the others, never itself | Nothing reports a ring yet; the read must not fail on one |

How far it reads: every open item behind a blocker to the walk's depth (3 by default), not the count's first 50. It goes by passes over the links within reach of all the candidates together, each item keeping its best two, so that a ticket on a ring can leave itself out. Measured on a scratch Postgres on 2026-11-29, under a load average near 29:

| Board | The key's read | The agenda, before | The agenda, after |
| --- | --- | --- | --- |
| 1,000 candidates each blocking a hub of 3,000 open tickets | 177 ms | 3.3 s | 3.6 s |
| 1,000 candidates each blocking a hub of 3,000 settled tickets | 31 ms | 8.3 s | 8.0 s |
| 1,000 candidates with no links | 7 ms | 0.51 s | 0.52 s |
| 1,000 candidates each blocking a ring of 50 | 36 ms | 1.1 s | 1.4 s |
| 200 candidates each blocking one of 30 tickets that all block each other | 13 ms | 0.59 s | 0.54 s |

Medians of five (the key) and three (the agenda), measured on the PR's first commit, before each row said what moved it. Run again with that built, under a load average near 23, the agenda on the first board took 3.1 and 3.4 s against 3.4 s before, inside the spread between runs. The agenda's times are the score's walk, which this ticket does not touch (SMD-4150). Walking each candidate apart, as SMD-4589's prototype did, took 12.7 s on the first board. On random boards with rings the read equals a walk of each ticket apart at depths 1, 2, 3 and 5 (test-schema [141]).

How far it needs to read, on today's boards (read-only counts, stable and canary identical, 2026-11-29): no ticket is on a blocks ring; 435 open blocks links join 296 tickets, and the longest chain is 29 links. Of the pairs of a blocker and an open ticket behind it, 1,569 lie within three links and 4,654 beyond, the farthest 17 links apart. Yet of the 230 blockers that are open tickets, 55 of them not themselves blocked, none has a higher stated level past three links than within three, nor past five. So the depth of 3 costs no order today, by level; no open ticket is dated, so the date half reads nothing at any depth.

On the gate cases the agenda gives 3 of the 7 pairs, from 1: `same-level` reads B, C, A. SMD-3662's eval did not move (top-1 0.429, mean tau 0.525, before and after).

**The blocked item, named (migration 157, the ticket's second PR).** A blocks link takes the blocked item off the default agenda, so the High or Critical a blocker now leads the list for was one of `left_out.blocked`, a count. The agenda answers `blocked_above`: the blocked items whose level is at or above the first listed row's, the first 10 named, the higher level first, each with its own blockers and `startable`, the first 5 rows of the same agenda at the end of its chains of blockers, with each row's place and how many links back it is. Over MCP they are lines under "Left out". No order, score or row moves. The ticket left the rule's edges to the build:

| Point | Settled as | Why |
| --- | --- | --- |
| Which level is compared | The one the score counted: stated, an open item's, inherited, or the unknown weight | The question is where the item would stand were it startable, and the score answers that. The gated key reads stated levels alone, since it weighs statements; this names an item and weighs nothing. Each named item carries that level as `counted`, and whose it is when inherited, since its own `level` shows a stated one alone |
| The first listed row | The first under the order asked | Under `due` the floor is the level of the row due soonest, so a dated Low at the head names more |
| No row listed | No floor: every blocked item counts, the highest level first | A scope where nothing is startable should say what is held, not nothing |
| How far back a startable ticket is looked for | To the end of every chain, with no depth and no cap | The ticket to start is the one nothing blocks, however far back; the longest chain on the boards is 29 links, and a walk stopped at the depth weight (3) would name nothing to start for an item whose free blocker is further back |
| An end of a chain that is no row | Counted (`roots`), not named | It is claimed, started, waiting, out of the scope, another system's or a ticket the brain does not hold: nothing this list offers to start |
| A ring with no way out | Named with nothing to start. `no_way_out` names each of the item's own blockers that no order of work finishes, on a ring or behind one, and the text says there is no way through it; so too where another chain does end in a ticket to start | Nothing else reports a ring, and "start X" beside a blocker that can never finish would promise what starting X does not give |
| The limits | 10 items, 5 startable rows each, fixed | The ticket asked for a limit; a parameter would change the agenda's signature for a number nobody has asked to set |

`ob1_blocked_roots` walks back from all the named items together, a link a pass, each (item, blocker) pair once, and reads a blocker's own blockers once a call. Then it finds what can be finished at all: an item nothing blocks, and pass by pass an item whose every blocker can be, each pass reading only the items blocked by one the pass before finished. On the scratch boards above, as built (2026-11-30, load average near 20): 59 ms for a hub with 1,000 startable tickets behind it, 165 ms for ten tickets on a ring of 50 with 1,000 behind it, 35 ms for ten of 30 that all block each other. The agenda around it stayed inside the spread between runs (first board 3.8 and 4.1 s against 4.2 s for 156's in the same run). With no depth, the cost that matters is a long chain's. One ticket at the end of a chain (load average near 13): 4 ms at 30 links, 12 ms at 100, 43 ms at 300, 0.26 s at 1,000; the same behind a ring. Review pass 2's first form of the second step, a pass over every item, took 5.4 s at 1,000. The walk itself still costs the square of a chain's length, which is where the 0.26 s goes. On a random board with rings the read equals a walk back from each ticket, and its dead blockers those a fixpoint leaves (test-schema [142]).

### As built (SMD-4596)

Migration 159 builds the second order the terms table below sets apart: over the work that waits on the maintainer, for the reader who reviews and merges. It is `review_list`, an operation of its own, and it moves nothing on the agenda: the agenda's answer is the same text before and after (test-upgrade [20cv]). No score moves.

Its rows are the live work claims, each with whose move it is (migration 158). A claim waiting on the maintainer is ranked, by a stamp or read from its week's lease, and says which. A claim whose state nothing says is listed after the ranked rows, unranked, the oldest first. A claim in work and a parked one are left out and counted.

The ranked rows are ordered by, in turn:

1. **The level of the claim's ticket, as the agenda counts it:** the stated level, an inherited one, or the unknown weight, read through `effective_priority` under the call's weights or the brain's defaults. Higher first. A ticket the brain does not hold counts the unknown weight.
2. **A row past the rise age.** A row whose wait is known, by its stamp, and is at least the rise age rises to the top of its level.
3. **The key (D2):** the higher level, then the sooner due time, of one item among what the claim's ticket gates, read through `ob1_gated_keys` exactly as the agenda reads it, and the tickets of the ranked rows that wait behind this one. The row names the item.
4. **The size (D14):** a large change later. Nothing states a size yet, so every row's size is null and the term orders nothing; SMD-4600 supplies the value.
5. **A stamped row before one read from its lease.** Among stamped rows the longer wait first; among rows read from the lease the older claim first.
6. Ticket key, piece key and claim id, so the order is total.

A stamp may name the work its claim waits behind. That row's front is the ranked row whose claim is on exactly that work, and the row is placed after its front whatever its own keys: a chain is sorted by its front-most row's keys, then by depth in the chain, then by each row's own keys. A front counts the rows queued behind it.

So a chain stands at its front's level. A High piece that waits behind a Low one is listed after it, among the Low rows and below every Medium row; the front names it as its key and moves up within its own level for it. That is D7 applied to the list: a blocker does not take the level of what it gates, and the lift that would change it is SMD-4601's, off by default.

A claim is a row for as long as it is live. The brain holds no pull request's state, so a claim stamped waiting whose pull request has merged, and which its holder did not release, is listed until its lease runs out.

The maintainer decided two points on 2026-12-01:

| Point | Decided |
| --- | --- |
| The rise age | 24 hours, a default a call overrides (`rise_hours`, 0 to 8760 hours; 0 rises every stamped row) |
| A row read from its lease | After the stamped rows of its level, the oldest claim first, and never risen: its wait is not known, since each renewal sets the lease again |

The rise keeps a row with no key from standing below every row that has one for as long as such rows arrive.

**Who stamps** (PR 4). The list ranks by stamps, so three clients write them, each where it knows the state:

- The session hook stamps a claim in work when a prompt arrives, where the claims hook is pasted (`recipes/session-capture-hook/`, 1.13.0) and the worktree holds one live claim. With several claims in one worktree, a stack of pull requests, it stamps none: a prompt does not say which claim it is about, and stamping all would take the ones that still wait off the review list. The agent stamps each.
- The agent stamps its claim waiting on the maintainer when it hands back with the next move the maintainer's, by the claim rule (CLAUDE.md and AGENTS.md, "Claim your work", step 5). Its note says what is asked, and a stacked pull request names the work it waits behind.
- The agent runner stamps its claim waiting on the maintainer when it publishes its draft pull request, over REST, best-effort.

The maintainer decided two more points on 2026-12-01:

| Point | Decided |
| --- | --- |
| Who says which state | The hook says in work, at a prompt: a prompt always means work has resumed. The agent says waiting on the maintainer, itself. The hook stamps nothing at a turn's end: a turn can end while the session waits on its own test run or CI, and that is not the maintainer's move |
| A brain with no `set_claim_waiting` | Quiet until the tool is there. The rule says to stamp only where the connector has the tool. The hook skips in silence, says so once in its log, and asks again every six hours, so stamping starts by itself after the release that carries migrations 158 and 159 |

The edges of the rule, as built:

| Point | Settled as | Why |
| --- | --- | --- |
| How far a chain is followed | 10 links. A row further back is ranked on its own and says so | A fixed depth bounds the read, and a row past it is still listed |
| A ring of rows that wait behind each other | Each ranked on its own, saying so. A row behind a ring row follows it | Nothing checks what a stamp names, so the read must end on a ring and say what it met |
| A front that is no ranked row | The row is ranked on its own and names no front | The work named is unclaimed, in work, parked or merged: nothing on this list to stand behind |
| Which rows give a front its key | Every ranked row placed behind it, at any depth, a piece of its own ticket included | The front of a stack stands ahead of a lone row of the same level, and a Critical two rows back is read |
| A role that may not read the claims | Refused by the table's name, with the fix | The agenda is soft about claims. Here they are the subject, and an empty list would read as "nothing waits" |
| A role that reads the claims and not what the score reads | Refused, naming the priority and items groups, the database's own message kept | The score is the agenda's (`effective_priority`, `ob1_gated_keys`), and the database's message names one table and no fix |

Measured on a scratch Postgres on 2026-12-01 (UTC), under a load average near 17: with 200 live claims, 100 of them ranked, 30 of those behind a front in ten chains of four, and 60 held tickets with blocks links between them, `SELECT * FROM review_list(...)` took 76 ms for the first 20 rows and 62 ms for 100 (medians of nine). The default agenda on the same brain took 59 ms.

### What stands behind the key

No single theorem. Each half has a result for one worker and a fixed set of jobs.

- **The date half is proven.** On one machine with any precedence, the largest lateness is least under earliest due date once each due date is moved back onto the jobs that must come first, and that needs no processing times (Jackson's rule with precedence, as Lawler, Lenstra and Shmoys's *Elements of Scheduling*, chapter 3, states it).
- **The level half is a derivation.** Lawler's least-cost-last rule, read with costs ordered by level, gives "the highest level over an item and everything behind it". That supports moving a blocker across levels (D7). Inside one level it is a tie: the key picks one of several best orders.
- **Level and date come from the same blocked item.** Taken from different items the order was not best on 184 of 3,000 small random graphs.
- **Every result reads everything behind an item,** not one link. On both boards today no higher level sits only two or three links on, so one link would lose nothing; on a seeded two-link chain to a Critical item due the next day, one link ranked the only path to it last.
- **With two or more workers no result covers it.** The agenda is drawn on by several agent sessions at once.
- **Priority inheritance** (Sha, Rajkumar and Lehoczky, 1990) gives the shape, a maximum worked out when read and never stored. It proves a bound on waiting where the system sees the blocking; on a board a link is asserted, so the proof does not carry over.

No study was found of a board kept by one person with agents doing the work. Every statement here about fit to such a board is inference.

### The three terms, as the target reads them

| Term | Rests on | What an item gates adds |
| --- | --- | --- |
| Priority | A level, stated on the item | The highest level it gates, then a tally by level of everything it gates: two Highs and a Low, not "three" |
| Urgency | A due time, on the few items or goals with a real deadline | A start-by time worked back from the dated item or goal it gates, down the chain between them |
| Capability | Links and status; a size where one is stated | Whether finishing the item can free what it gates at all |

Some of what was borrowed is a fact about the board, not about one item, and belongs to the readers of the agenda: a second order over work that waits on the maintainer; a report of where work waits, stage by stage; a limit on unattended starts while drafts wait for review. None of it enters `effective_priority`.

### The practices, and the kind of each "no"

Three rounds of research read each practice against its sources. The first two asked what today's board could absorb and turned nearly everything down for a missing input; D3 set that aside. A practice is declined on its merits, for an input nobody sustains, or because it belongs elsewhere.

| Practice | Verdict | Why |
| --- | --- | --- |
| Earliest due date over precedence | Taken | D2's date half, and the start-by time |
| Critical path: the latest start from a dated goal | Taken, as the start-by time | A chain cannot run in parallel, so the date less the chain is a necessary bound. Float is declined on merits: it protects a published schedule, and the brain keeps none |
| Least cost last; priority inheritance | Taken, as the key's shape | A maximum, never a sum |
| A tally by level in place of the count | Taken | Levels do not add: three Lows are not one High |
| "A required issue is not stated below the issue requiring it" | Taken, as a finding | One company's users stated the rule; it was delivered as a check a person acts on (Raatikainen and others, 2022) |
| Pull; a limit on work in progress | Elsewhere | An admission rule for a reader of the agenda. Added to every score it changes no order |
| Theory of constraints | Elsewhere | Its constraint is a resource or a policy, never a work item. Naming the constraint (D9) and measuring it are taken; ranking items by it is not |
| Kanban's classes of service | Elsewhere | A pull preference with a share of capacity for each class. Three of the four are already the level, the due time and the default |
| Shortest first; cost of delay over duration | Taken, as three bins inside one score (D14) | Proven for one worker with known durations. As three bins (small, unsized, large) it held; as a ratio across levels a small Medium passed the large High runner, against D1 |
| A number for cost of delay on each item | Unsustainable | Pairwise scoring of 14 requirements took about an hour and its users found it tedious (Karlsson and Ryan, 1997) |
| Three-point estimates; a sampled criticality index | Unsustainable | Three judgements an item, and a term that differs between two reads of one board |
| Critical ratio; slack | Merits | No result says it is best, and in one study it left about twice as many jobs late as due-date order |
| ABC classes | Merits | A class is computed from a measured quantity and sets how closely an item is watched, not what is served first |
| A sum of gated worth | Merits | It grows with the board and put SMD-2301 first, against D1 |
| SWOT classes as an ordering term | Merits | Its own literature says it sorts and does not order: "One cannot simply add up the number of pluses" (Weihrich, 1982). As a kind of reason on a goal, kept apart from the level, it is left for later |

### What the prototype broke

The target was run on a scratch database before it was recorded, as a query over the agenda's output. These are open, and each is in the ticket that builds the part.

- **The lift is not yet guardable.** One asserted link to an Urgent item put a Medium at 4.0, above every High, and review after the fact was the only protection. A Low's own due time rode at the lifted level. Restating the gated item's level lifted a blocker over an operator's deliberate Low.
- **A derived date inside the score stacked with the unblocks step, and one added link bought it.** The head of a chain to a dated item read 3.5 where a peer whose own due time was the next day read 3.4, and a ticket linked into a dated chain after the date was stated took the full +0.4 at once. These are the guards D12 needs. The same run showed a blocker of an item due the next day passing a blocker of an undated High, which was first written here as contradicting D2; it is the order the gold asks for, and D12 decides it.
- **A blocks link takes the blocked item off the default agenda,** so a blocked High or Critical is only a count. The agenda has to name it. Built: migration 157's `blocked_above`, under "As built".
- **The key does not see co-blockers.** 128 open tickets have two or more open blockers. An item whose gated tickets all stay held by another blocker can pass one that frees a ticket outright.
- **The walk back from a goal has no rule for a cycle,** and nothing reports tickets that block each other in a ring.
- **Size is gamed by splitting a ticket** until a piece is defined.

So two cautions this record already carried held when tested, and were kept on that evidence: a term added to the level must not cross a level, and a fact about the whole board must not move one item's score.

### The path

Each stage reads only what is stated by then, and a key is empty while its input is absent.

1. **SMD-4594**, the key in the agenda as D2, D5 and D6 fix it, read exactly and named on the row. Built (migration 156), and a blocked item at or above the first row's level is named with the tickets to start (migration 157).
2. **SMD-4595**, a finding where a blocker is stated below what it blocks, and an optional "not a gate" mark on a link.
3. Beside those, for the readers of the agenda: **SMD-4596**, an order over work that waits on the maintainer, built as `review_list` (migration 159, "As built (SMD-4596)" above), with a claim's stamps of whose move it is (migration 158) and the three clients that stamp ("Who stamps", above); the pilot is its last pull request. **SMD-4597**, the report that tests D9; **SMD-4598**, the agent runner taking the agenda's order, which it does not read today.
4. **SMD-4599**, a gated near date as urgency in the score, with its guards; the start-by time further back along a chain; and a goal's date from a parent, a project or a capability record (D8, D10, D12).
5. **SMD-4600**, the tally, the workability test and the size bin (D14).
6. **SMD-4601**, the lift as a weight with its guards and gold, shipped off and made the default once the guards hold (D7, D13).

Before any default changes, each of these is measured on four gate cases beside SMD-3662's eval (`evals/priority-gates.ts`, SMD-4589 PR 2): small boards whose gold order, the maintainer's of 2026-11-28, turns on what a ticket blocks. The order main's agenda gives each case is recorded there, so the ticket that moves it records the new one; `evals/README.md` holds the dated results.

Two of the four golds differed from the decisions as first made, and the eval keeps the gold. `date-or-level` puts the blocker of a ticket due the next day ahead of the blocker of an undated High, where D2's key reads the level before the date; D12 was decided to meet it, and SMD-4599 builds it. `low-to-critical` puts a Low blocker of a Critical ticket first, which only D7's lift gives, and D7 kept it off by default; D13 was decided to meet it, and SMD-4601 turns the lift on once its guards hold.

### What this section will amend when it is built

SMD-4594 amended decision 5's "Instead of" entry, which listed a lexicographic order as declined, and "The agenda's tie on a score" below, whose order of ties it extends. Nothing else above this section changes until its ticket lands. SMD-4599 amends the weights table's Urgency row, whose borrowed due time is one hop by a hand-set `due_ref` today, and the sentence that no score moves. SMD-4601, when its guards hold and the lift becomes the default, amends "Level first": the level of what an item gates may set its level, while the count and the added terms still only order inside one.

## What this reverses or amends

- **SMD-2074's scope note.** Ticket ranking was left to Linear. It is now in scope as one of four kinds of item (decision 9). The priority terms go in a read of their own, `effective_priority`, which takes all four kinds; `node_state`, which reads thoughts and the tickets they carry, is unchanged (SMD-3667, amended 2026-11-05).
- **SMD-2653's options.** Decision 8 settles it: the digest stops reading `importance` altogether, so no key's value of it steers the digest. That is close to the ticket's option 2, with nothing left to filter by key.
- **SMD-1920's "value/priority" field.** The plugin keeps its column, and the brain's reads see only what the plugin states through the core (decision 8).
- **SMD-2684's board section.** It takes the agenda's order (SMD-3669).
- **The agenda's one order.** SMD-4192 lets the client choose it (migration 129). `priority`, the default, is SMD-3669's. `due` lists the items with a due time first, soonest first, then the undated ones by priority, a stated None among them, for a question about deadlines. The board section keeps `priority`.
- **The agenda's tie on a score.** SMD-3669 broke it by the sooner due time, then kind and key, so among items of one level blocking three or more the key decided: on 2026-11-12's board the Medium blocking 50 open items came last of eleven at 2.2. Since SMD-4264 (the maintainer, 2026-11-12; migration 137) the count of open items it unblocks comes after the due time and before kind and key, under both orders. No score moves, so search's blend and level first are untouched; a graded term, rising with the count, was the option turned down, as it changes every score for an order only ties need. Since SMD-4594 (the maintainer, 2026-11-27 and 2026-11-28; migration 156) the order is no longer a tie-break on the score: among items of one level plus urgency it is the sooner own due time, then what the item gates (the highest stated level, then the soonest due time, of one open item behind it), then the unblocks step, then the count, then kind and key. Still no score moves; a row carries the item read and the place its score gave it.

- **`operator-surface-tiers.md`'s "Not decided here"** listed the importance scale as non-core schema whose adoption is "a migration decision of its own", and **`operator-gui-dashboards-analysis.md`'s** open question 5 asked whether to drop importance or define one scale in core. This record answers both: the core gets this scale (SMD-3663's migration), and `importance` is retired. Each doc carries a note pointing here.
- **Vendored readers of `importance`.** Retiring it means no core read and no priority read uses it. brain-health-monitoring keeps its own reads until it is ported or retired, and that port may not carry the read into the core. lint-sweep's port to `db/lint-sweep.ts` (SMD-3318) dropped its two `importance` checks; its `views.sql` keeps them, over `schemas/enhanced-thoughts`' column.

## Order

1. **SMD-3662**, the eval and its baseline on today's main, can start now. It pre-registers the bar before any priority read is measured. **SMD-2653** can also land now: `weekly-digest.ts` stops reading `importance` and ranks by recency until the effective priority exists (decision 8).
2. **SMD-3663**, decisions 1, 2, 4 and 10 as a migration: the assertion table, the projection, `assert_priority`, `clear_priority`, `priority_of`, `priority_history` (every assertion on an item, closed ones included), and the source declaration.
3. **SMD-3665**, the open item, the fourth kind. It is decided by decision 1 and needed by decision 8's plugin path.
4. **SMD-3664**, the operations over REST and MCP.
5. **SMD-3666**, the sources: board-sync with due dates, the ingestion contract, frontmatter and plugins (decisions 3 and 8).
6. **SMD-3667**, decision 5 as `effective_priority` (built as a read of its own; see "A read").
7. **SMD-3668** (search) and **SMD-3669** (agenda), each measured by SMD-3662 before any default changes.
8. **SMD-3670** (inferred), **SMD-3671** (sleep's review) and **SMD-3672** (the GUI).

## Not decided here

- **A holder other than the maker.** Every caller holds a key or a sign-in the operator provisioned (`MCP_ACCESS_KEYS`, the authorization server's clients), so "whose priority" is the maker's, at the maker's tier. Priorities held for a team, or by one agent for another, wait for a case.
- **Inheritance through mentions.** A thought that only mentions an urgent project doesn't inherit from it. Only explicit links do (parent, spec, the tickets a thought is about). Whether mentions should count waits for SMD-3662's numbers.
- **The weights' final values.** The table above is a starting point. SMD-3662 tunes it, and SMD-3667 holds it as settings.
- **Recurrence.** A recurring task's next due time (home-maintenance's `frequency_days`) belongs to the open item (SMD-3665), not to the assertion.
- **In the build (SMD-4589).** How deep the workability test reads; which goal supplies a date or level when an item has more than one (D10); what withholds derived urgency from a link added after a date was stated, what keeps it from stacking past an item's own date, and whether a blocker more than one link back reads the gated date or the start-by time (D12). Each is settled in the ticket that builds the part.
- **Forgetting.** An assertion's reason is text and may hold personal data. `forget_thought` (SMD-1723) has to reach the assertions on a forgotten item. SMD-3663 names the rows, and SMD-1723 builds the reach.

## Related

- SMD-3660 (the program) and its children SMD-3662 to SMD-3672.
- SMD-4589 (weighing what an item gates) and the tickets that build it, SMD-4594 to SMD-4601; SMD-4150 (a stored projection, which a deeper exact read would need).
- SMD-2074, SMD-2061 and SMD-1994 (`node_state`); SMD-2271 (transitive freshness, the pattern for inheritance).
- SMD-3596 and SMD-3597 (work claims: held work isn't startable); SMD-2684 (`plan_context`).
- SMD-1726 and SMD-1724 (`said_by` and trust); 046 (the trust ceiling); SMD-1997 (`docs/event-log-as-truth.md`).
- SMD-2682 (the self-steering gate); SMD-3274 (federated trust); SMD-1920 and SMD-2311 (plugins).
