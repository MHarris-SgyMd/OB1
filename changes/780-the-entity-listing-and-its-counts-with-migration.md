# 780. The entity listing and its counts, with migration 170's two indexes: PR 2 (SMD-2993)

PR 2 of SMD-2993, after PR 1 (OB1 PR 1068, the two reads) and PR 1b (OB1 PR 1090, the entity read by id at `/v1/entities/{id}`). PR 3, the bounded path, follows.

**What it adds.**
- **`list_entities`** (`GET /v1/entities`, read scope). Each entity listed carries its id, type, name, first and last sighting, and `mentions`: how many thoughts mention it under `role` and `extraction_key` — the `total` the entity read gives under the same filters (the ticket's Verify).
  - **By name**: every entity the name stands for as the writer resolves it (016's rule: case, spacing and punctuation folded; a name a person merged into an entity finds that entity), one a type, in type order, with no cursor. A name under two types lists both: the Verify line the maintainer moved here on 2026-12-14.
  - **Otherwise**: the entities of `type` (all six by default) with at least `min_mentions` mentions (1 by default; 0 lists the unmentioned too), the most recently seen first (`recent`, last_seen_at then id) or the most mentioned first (`mentions`, the count then id; a minimum of 0 reads as 1 there, and the reply's `minMentions` says so). A cursor pages on; one made under another selection, or given with a name, is refused `REFUSED_CURSOR` (`filters`).
  - **The most recently seen are walked** by migration 170's index, each type's run merged, a window at a time: four pages or 100 entities first, each window four times the last up to 20,000, five a call (`ENTITY_LIST`). An entity is kept once its mentions reach the minimum, counted no further; the page's own are counted whole. A page still short after five windows comes back with a cursor and `partial: true`, so no call reads every entity: sparse filters or a high minimum page on from where the walk stopped. Each window reads its own last entity in its own statement (PR 1's rule).
  - **Under a source's key**, and in the most mentioned order, the mentions under the filters are counted first, then the page joined to its entities. A source's key reads the partial index, the statement naming its predicate beside the key so the plan a prepared statement keeps for any key still proves it.
- **`entity_counts`** (`GET /v1/entity-counts`, read scope; a path of its own so no entity id is taken for it): per type, its entities (every one), those with a mention under the role and pass (`mentioned`) and those mentions; the mentions by role (author, recipient, cc, participant, and null for a plain mention); and the whole. SMD-2140's audit reads it under `source:api:gmail`.
- **Migration 170**: `ob1_entities_type_seen_idx` on `ob1_entities (entity_type, last_seen_at DESC, id DESC)`, and `thought_entities_source_key_idx` on `thought_entities (extraction_key, mention_role, entity_id)` partial on `extraction_key LIKE 'source:%'`. Each is built inside the migrator's transaction (4.0 s and 1.3 s at a million thoughts), kept when found in its shape, and refused, by name, when anything else holds its name or it is INVALID (migration 100's rule).
- **The name route.** The entity read's description and its not-found words now send a name to `list_entities`. [36]'s name-resolution rows read through the listing instead of the store directly.

**Why.** SMD-2993's Work item 5 (decided 2026-10-26): entities by type, newest first, with a minimum mention count, paged, plus counts per type and per entity, which SMD-2140's audit reads; and the name lookup the maintainer moved here on 2026-12-14. The maintainer's choices of 2026-12-14, after a probe at a million thoughts: a migration with both indexes, the most mentioned order under any filters with its cost stated, one PR, and the Gmail thoughts lacking an author mention a thought-side read of its own (SMD-5326).

**Held.**
- test-rest-sql [37]: through both doors, one reply, the names in the text alone; each listed count equal to the entity read's total under the same filters, under a key and under none; a type at a minimum, the most mentioned with ties by id, a minimum of 0 listing an unmentioned entity, the most mentioned's 0 read as 1; paged two at a time in either order, each entity once; a name under two types listing both in type order (ids planted against it), a type asked, a merged name, a role and source's key, names of nothing; a source's key counted first; a walk bounded to one window of two a call stopping short with a cursor and going on to the end; two entities seen again mid-walk, the listed one not listed again; every cursor refusal; the counts through both doors matching the database, of a type and under a role, and under no filter the brain's own; a count whose connection is lost mid-read rejecting alone, no promise left rejected, the next answering; an entity nothing holds never listed nor found by name, one held by each of an edge from it, an edge to it, a merge record, a priority statement (open, then cleared) and a due reference alone listed with 0 and found; the schema's bounds; scope.
- test-rest-sql [36]: the name rows through the listing; the not-found words.
- test-server [23h]: the replies, values and refusals; the cursor's rules; the core's refusals before the store, its passing of the selection, the name's resolution first, and the short page's cursor. [23g]: the not-found words.
- test-schema [154]: both indexes in their shapes and commented; a type's newest page read from the index unsorted, and a generic plan reading the partial index only where the statement names its predicate; a re-apply a no-op; another shape, no predicate, a table under the name and an INVALID index refused by name.
- test-client's samples for both operations; the REST client regenerated.
- 63 mutants of the store's plans, the core, the cursor, the value's guard, the scopes and the migration's checks, each caught by a row of these sections. Two more did nothing at the operation level, a type clause where the ids or the lines were already the type's, and their clauses were removed.

**Cost.** Medians, on a scratch brain of stable's shape (12-13: about 5 entities and 16 mentions a thought, a heavy head), with last sightings spread over a year and a source's key with roles on a tenth of the thoughts (`~/.cache/smd2993/pr2/`). At a million thoughts: 4.95 million entities, 15.7 million mentions, 400,000 of them the source's.

| Read | Stable's size | A million thoughts | Without migration 170 |
| --- | --- | --- | --- |
| A page of the most recently seen, any type or one | 1 ms | 1 ms | 120–190 ms |
| … at a minimum of 50 | 25 ms | 26 ms | — |
| A sparse walk, a call: a minimum of 1,000; a role under no key; an extraction's key with a role it never carries | 64–70 ms | 0.1 s; 0.2–0.5 s; 0.5–2.0 s | — |
| The most recently seen under a source's key | 1.6 ms | 47–90 ms; 134–166 ms deep in the walk | — |
| A walk at a minimum of 0 past 100,000 entities nothing holds, all the newest (a call) | — | 0.15–0.6 s, the held test's four probes an entity (0.05–0.08 s at a minimum of 1) | — |
| The most mentioned under a source's key and role | 2 ms | 7 ms | 300 ms |
| The most mentioned under no key | 19–24 ms | 1.1–1.4 s | — |
| A name's entities | 2.5 ms; 5 ms under a role | 11 ms; 0.3 s under a role for the busiest | — |
| The counts under a source's key | 11 ms | 0.2–0.6 s | — |
| The counts under no key, or an extraction's key | 51 ms; 35 ms of a type | 3.6–12 s; up to 17 s under an extraction's key and a role | — |

The counts first grouped every mention by entity and role with distinct counts across grouping sets: 15 s at a million thoughts, rewritten to a count by entity joined to its type, and mentions alone by role. The most mentioned first joined every counted entity before the page: 6.3 s, rewritten to count, page, then join. No read has a time bound or a concurrency bound yet (SMD-5256).

**Tidied while the files were open.** After the fourth pass, two tidy readers' 38 items, all behaviour-neutral: comments that described earlier versions or stale numbers, two docblocks on the wrong declarations, a constant beside its sibling, duplicated explanation, rewraps, one repeated phrase cut from `list_entities`' description; in the tests, a reply type that drops three casts, names that said what they no longer held (`firstTwo`, `rest3`, a second `after`), a message printing what it asserts, a redundant conjunct, a cleanup name.

**Follow-ups.**
- SMD-5326: the thoughts that lack a mention (the Gmail audit's thoughts with no author), a thought-side read.
- SMD-5338: record_thought_entities stamps its transaction's start, so an entity's last sighting can move back and a walk list it twice.
- SMD-5348: delete_thought leaves the entities a deleted thought alone named; the listing skips them, the delete should prune them.
- SMD-5255, widened: a forgotten text's words survive in an entity's name and in `merged_from`, which the name lookup resolves.
- SMD-5256: no read has a time or concurrency bound; the counts under no key take seconds at a million thoughts.
- PR 3 of SMD-2993: the bounded path.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | A `mentions` cursor whose count is past Postgres's int, and a NUL in `name`, answered 500 | run-it | the cursor's count held to the int, refused `REFUSED_CURSOR`; the name refuses a NUL, 400 (5201f8b32) |
| 1 | The walk's place filtered its id row by row: a page deep in a group sharing one sighting read the group up to it (22 ms a page 240,000 deep) | run-it | one row comparison the index reads as its condition, 0.1 ms (5201f8b32) |
| 1 | A name whose entities none reached the minimum read as a name of nothing; under `mentions` a name's minimum was raised to 1 | walkthrough, cold-read | `nameMatched`, and the reply says which, naming min_mentions 0; a name's minimum as asked (5201f8b32) |
| 1 | A sparse walk's short page sent an agent paging across a large brain and dropped the key hint | walkthrough | the short page names the one-call reads and gives the hint (5201f8b32) |
| 1 | entity_counts read its three counts in three snapshots | cold-read | one REPEATABLE READ, read-only transaction (5201f8b32) |
| 1 | The walk's once-only claim was false where a writer that began earlier commits later (last_seen_at moves back; 32 listed, 31 distinct) | cold-read, run-it | stated in the description and README; the writer's GREATEST filed as SMD-5338 (5201f8b32) |
| 1 | No held-elsewhere warning on the listing; the costs disagreed and left out sparse walks and the counts under an extraction's key; "By role in the role" | walkthrough, run-it | stated and aligned, the changelog naming short pages and costs; the heading names the key (5201f8b32) |
| 2 | entity_counts' transaction (pass 1's fix) left four promises rejected with no one to catch them when its connection was lost mid-count | run-it | the three counts as one statement, so one snapshot with no transaction (1ce006192) |
| 2 | The most mentioned's 7 ms held only with a role; the counts read the mentions twice, not once; the changelog left out a sparse walk's cost; the README overstated a deep page; the record's mutant count was stale | cold-read, run-it | each said as measured, the 1M counts timed again (1ce006192) |
| 2 | The one-snapshot claim has no row of its own | cold-read | held by the statement's form: one statement cannot be split by a hook (1ce006192) |
| 3 | delete_thought leaves entities nothing holds, which no read had reached; the listing listed and confirmed their names at a minimum of 0 and by name | walkthrough | at the maintainer's choice, forget_thought's bare rule: never listed nor found by name; delete_thought's prune filed as SMD-5348 (154ba8b12) |
| 3 | The name lookup confirms a guessed name only a since-forgotten thought merged in | walkthrough | stated; SMD-5255 widened to merged_from, at the maintainer's choice (154ba8b12) |
| 3 | The listing's caution came after the names | walkthrough | before them, as thought_entities' notice (154ba8b12) |
| 3 | A source's undercount is invisible to every read; two roles in one thought count once; `entities` ignores the filters | run-it | said in the descriptions and README, found by running the audit through the typed client; SMD-2140 told (154ba8b12) |
| 3 | Two mutants caught by chance: type order by random ids, and a last-row mutant near equivalent since the row comparison | mutant | ids planted against type order; the mutant moves the whole row (154ba8b12) |
| 4 | The held test called 141's plpgsql test once an entity: a walk at a minimum of 0 over bare entities spent 0.4 to 1.4 s a window | run-it | the right to read the statements checked once a call, the statements read inline (540752e04) |
| 4 | The held test in the name lookup lifted its estimate past JIT's thresholds: 107 ms a lookup at a million thoughts for a connection's first runs | run-it | the found entities checked in a statement of their own, 7.5 ms (540752e04) |
| 4 | The bare rule read open statements only, not 139's any statement | run-it | 139's (540752e04) |
| 4 | No row held an entity by an edge to it, a priority statement or a due reference | cold-read, run-it | a row holds each alone (540752e04) |
| 4 | A misplaced docblock, a dead branch, stale prepared names; a 4,300-character description; costs that disagreed; no Follow-ups | cold-read | moved, cut, renamed; the description trimmed to what an agent acts on; the costs as measured; Follow-ups added (540752e04) |
