# 803. The bounded path between two entities, measured first: PR 3 (SMD-2993)

PR 3 of SMD-2993, after PR 1 (OB1 PR 1068, the two reads), PR 1b (OB1 PR 1090, the entity read by id) and PR 2 (OB1 PR 1100, the listing and counts). The ticket's Work item 3: optional, its cost measured before shipping.

**What it adds.**
- **`entity_path(from, to, max_hops?)`** (`GET /v1/entity-path`, read scope): the shortest path between two entities through 016's `ob1_entity_edges`, either way round, of `max_hops` or fewer (1–4, default 3). By id alone: an id that is no uuid, or no entity's, is `ENTITY_NOT_FOUND` (404). An entity no thought holds any longer (a deleted thought's residue) is answered by its id, as the `entity` tool answers it, until SMD-5348 prunes it. Its REST route is a path of its own, as the counts' is, so no entity id is taken for it. The reply's `outcome` is:
  - `found`: a shortest path, though another of the same length may stand. It gives the entities in order, and a link a hop: the relation, with its direction, that the most thoughts state between the two entities. The direction is taken from the hop's first entity — `out`, `in`, or `both` for the symmetric relations. The link also gives its support, a superseded thought's counted, and its highest confidence.
  - `none`: no path within the cap. `capReached` is false when an end's entities ran out, so none stands at any length, and the reply names a larger cap only when the cap ended the search and was under 4.
  - `bound`: the search's next step would read past its budget. A path may still exist; no next step is named.
- **The search** (`SqlStore.entityPath`, `ENTITY_PATH`): one `REPEATABLE READ READ ONLY` transaction, so the whole read is one snapshot and a write while it runs is not seen.
  - It runs breadth-first from both ends. Each step expands the side whose frontier has fewer edge rows, counted from 016's from- and to-indexes, each read no further than one row past the rows left; a side's count is kept until it expands.
  - It stops as the two meet, at the cap, as a side runs out of entities, or before a step that would read past the budget of 20,000 edge rows.
  - In the snapshot a count is the rows its side's read returns, so the budget holds with no limit on the read.
  - The path is rebuilt from each side's parents. Each hop's link is made from the rows its expanded end's step read, and the path's names are read in the same snapshot.
- **No migration**: 016's from- and to-indexes answer the search's reads, and `ob1_entities`' primary key the ends and the names.

**Why.** SMD-2993's Work item 3, ob-graph's retired shortest path (SMD-2920) as a core read: optional, its cost measured before shipping. Once it was measured on PR 1's bench graph (2026-12-15), the maintainer chose to ship it with a fixed bound. A\* was asked about and weighed. It has no admissible heuristic but a precomputed landmark table (a migration and a worker), and that table's bounds are weak in a graph around a hub (nearly every entity one to three hops from any landmark), so it would expand about what this search does.

**The measurement** (`~/.cache/smd2993/pr3/`). The first search expanded the smaller frontier, by its count of entities: a hub is one entity and hundreds of thousands of edge rows, so it expanded the hub first, spent the budget there, and nearly every path to the hub ended `bound`. Choosing the side by its edge rows answered most of them. At four hops, with the side chosen by edge rows, budgets of 20,000 and 50,000 rows took 0.2 s and 1.9 s at the worst; with the side chosen by entity count, a budget of 200,000 took up to 97 s.

**Held.**
- test-rest-sql [38]:
  - through both doors, one reply, the names in the text alone and the ends' names not in the head
  - each hop's relation, direction and support, a superseded thought's counted
  - three hops found at the default cap and none at two
  - four found only at four, read from either end as the same path reversed with each direction turned
  - one entity both ends, no hops
  - an entity with no relation, none
  - the budget reached at the first step, bound, no next step named
  - none below four hops naming four
  - from a hub of thirty relations to an entity on one within a budget of ten rows, and of exactly one, found, the cheaper side expanded
  - a chain into the hub whose start's side expands three times running, `read` the rows of each frontier expanded
  - from a spoke through the hub to the chain's start within twenty rows, found, each side's count taken again after it expands
  - a hop with a second, weaker relation sorting before it by name, the link its strongest by support
  - MCP's value carrying both ends
  - a side grown by thirty rows between its count and its read, at the first step and at the second, and by three within the budget, not seen, found as before the write
  - a hop withdrawn while the search runs, the path and each link as the snapshot held them
  - a connection lost between steps, the call rejected alone, no promise left rejected, the next call answered
  - the budget spent across steps, bound with the rows read so far
  - an end with no relation asked as either end, none with `capReached` false
  - a hop's relation running into and out of its first entity, and a symmetric one stored either way round, each said as it runs
  - a relation stated once each way on a hop, and against another relation, the link its own
  - a hop stated by two thoughts at two confidences, written in either order, the link's confidence the higher
  - MCP's links whole
  - none at the default cap naming four
  - both ends unknown, refused naming the first
  - a fractional cap, 400
  - ends padded and in upper case, answered trimmed and lower-case
  - none at a cap with `capReached`, and an entity with no relation none with it false, said as no path at any length
  - an id that is no uuid, or no entity's, 404
  - the schema's bounds
  - scope
- test-server [23i]:
  - the replies (each outcome, each direction, the caution before the names and the ends by id in the head, a larger cap named only where the cap ended the search) and the value without names
  - the guard keeping `from` and `to` as an entity id that starts with a digit and as verify_deliverable's status words in its ILLEGAL_TRANSITION refusal
  - the core refusing an id that is no uuid before the store is asked, and one the store does not find naming it, trimming and lower-casing both ends, and passing `capReached` with none alone
- test-client's sample; the REST client regenerated.
- 45 mutants of the final search (one snapshot, each link from the search's rows), its core, the reply and the contract: 44 caught by a row of [38] or [23i]. One, `read` taken from a side's count rather than its read's rows, is equivalent: the snapshot makes the two the same. Review pass 3's reader wrote 108 of its own over the whole diff, and each of the 18 it showed unheld by a run had a row. Review passes 2 to 4's mutants of the retry, `changed`, the read's limit and `stoppedAt` went with them in review pass 5.

**Not held by a row.**
- A side's count kept until it expands (review pass 1): since `read` counts the rows read, pass 1's row of exact `read` no longer holds it, and recounting every step answers the same with more rows counted.
- The counts' `bound` was equivalent while the read carried its own check (review passes 2 to 4); it is the only one now, and the budget rows hold it.
- The lost-connection row holds Bun's behaviour under the transaction, not a line of this code: it passes on the search without one too.
- Two commits' `held:` tags are wider than their rows (review pass 4): e4f8b08ce's guard for `from` and `to` is held by [23i], and by [38] only when an entity's random uuid starts with a digit; 4d257ca2f's read of no more than one row past the rows left, taken out in review pass 5, was held as its check, not its limit.

**Cost.** Medians through the store, on a scratch brain of stable's shape (PR 1's bench: about 14 edge rows a thought, a hub on 36% of thoughts). At a million thoughts: 4.95 million entities, 14.3 million edge rows.

| Read | Stable's size | A million thoughts |
| --- | --- | --- |
| Random linked pairs, three hops | 4.3 ms, max 17 ms; 33 found, 27 none | 24 ms, p95 49 ms, max 124 ms; 18 found, 41 none, 1 bound |
| Random linked pairs, four hops | 5.3 ms, max 18 ms; 49 found, 11 none | 24 ms, p95 67 ms, max 76 ms; 34 found, 18 none, 8 bound |
| A linked entity and the hub, three hops | 3.7 ms, max 16 ms; 18 found, 2 none | 17 ms, p95 90 ms; 14 found, 6 bound |
| A linked entity and the hub, four hops | 4.2 ms, max 24 ms; 20 found | 17 ms, p95 74 ms; 14 found, 6 bound |

The pairs are drawn afresh each run, so the share ending `bound` swings from run to run. The runs pooled are every run at a million thoughts after review pass 1's fix of the links read: the table's, review pass 2's four, review pass 5's reader's five, and two sessions of four and an A/B on the final code. Pooled, random pairs ended `bound` 41 times in 1,260 at three hops (one in 18 to 50 a session) and 231 in 1,560 at four; a pair with the hub ended it 2 to 7 times in 20. Warm runs answered random pairs at a p95 of 23 to 331 ms a run, the slowest call 564 ms; the first run of a session on a cold cache took up to 6.6 s. Runs before review pass 1's fix, when a hop at the hub read every row of the hub's, took up to 360 ms warm.

The table was measured on the search before review pass 5 made it one snapshot and took each hop's link from the rows its step read. The two searches were compared pair by pair in one session, the order alternating (`~/.cache/smd2993/pr3/bench-ab.ts`): the same answers for all 580 pairs; the median 1 to 13 ms higher (the transaction's own statements); the p95 the same within noise (47 against 62 ms, 60 against 55, 23 against 24, 49 against 50); the slowest call 128 ms against 98.

The bench graph's relations join a thought's entities in id order, so its paths are not stable's; the bound's share on a real brain is unmeasured.

**Tidied while the files were open.** A fresh tidy read after five review passes: comments in the store and the tests that were stale, tangled or past the file's width, blank lines, and in this record and the README bullet, run-on bullets split and sentences joined or split, each checked against the code. The code is unchanged (transpiled, comments dropped).

**Follow-ups.**
- SMD-5256: no read has a time or concurrency bound; this one's budget bounds its reads, not its time under load.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The links read joined each hop on both ends, and the two single-column indexes were ANDed whole: a hop at the hub read every row of the hub's, 1.7 million index entries at a million thoughts, outside the budget | run-it | each hop read from the end the search expanded, by its index alone; about 81,000 entries at worst (e4f8b08ce) |
| 1 | MCP's structured `from` and `to` were null for ids that start with a digit (the guard's token rule) | run-it, cold-read | held as uuids (e4f8b08ce) |
| 1 | Both sides were counted every step | cold-read, run-it | a side's count kept until it expands, held by a row of exact `read` (e4f8b08ce) |
| 1 | The strongest-link row passed with the order by support removed: its weaker relation sorted after the stronger by name | cold-read | the weaker relation sorts first (e4f8b08ce) |
| 1 | The bound reply blamed an entity on the way when a busy end can cause it, with no next step; none below four hops did not name four; the description's bound rate was four hops' and its cost left out the counts | cold-read, walkthrough, run-it | each said as it is; the costs measured again, the hub sample's swing stated (e4f8b08ce) |
| 2 | Pass 1's guard rule held every structured `from` and `to` to a uuid: verify_deliverable's ILLEGAL_TRANSITION refusal lost its two statuses over MCP | cold-read | a uuid or a token, held by a row on that refusal (4d257ca2f) |
| 2 | The neighbour read had no limit: a write between a side's count and its read was read past the budget, `read` reporting the stale count | run-it, cold-read | read no further than one row past the rows left, bound past them, `read` the rows read; held by a side grown through a test hook (4d257ca2f) |
| 2 | `bound` was defined as the budget read first, where it is the next step that would read past it | cold-read | defined as it is in the description, the result type and the store's (4d257ca2f) |
| 2 | `none` named a larger cap also when an end's entities ran out and no path stands at any length | cold-read | `capReached` says which; a larger cap named only where the cap ended the search (4d257ca2f) |
| 2 | `changed` answered `read: 0`, and the budget was stated per call where it is per search | cold-read | both searches' rows counted; a call that searches again said to read up to twice the budget (4d257ca2f) |
| 2 | The cost figures differed across the description, the README, the store's comment and the record | cold-read, run-it | one set, from five runs at a million thoughts (4d257ca2f) |
| 2 | With `read` counting the rows read, no row held a side's count dropped after it expands; the count's own bound, the read's limit and the links read's index changed no answer | mutant, cold-read | a path from a spoke through the hub within twenty rows holds the count; the three bounds recorded as held by no row (4d257ca2f) |
| 3 | A bound's one next step, "ask from an end's neighbour", helped only where the crowded entity was that end, and the reply named none | walkthrough | `stoppedAt` per end, and the reply names an end to ask from a neighbour of or an entity on the way to split at, the maintainer's choice; the split followed finds both halves (e8d65c883) |
| 3 | A write during a search could make `none` say "at any length" while a path stood before and after it | run-it | the reply and the description say it is the graph as each step read it, the maintainer's choice (e8d65c883) |
| 3 | A larger max_hops promised at the cap of 4; `read` described as every row read, the probe past the budget not counted; "the search read" both searches' rows | run-it, cold-read | each said as it is (e8d65c883) |
| 3 | A found path read as the only one; the refusal's name lookup a dead end for a partial name; "edge rows" beside "relation rows" | walkthrough | "a shortest", the name in full and the thought route, one word (e8d65c883) |
| 3 | 18 mechanisms no row held, among them the budget across steps, a hop's direction from its edge's `to` end, the symmetric hop a coin toss on random uuids, and a core row's title wider than its condition | mutant, cold-read | the reader's rows taken in the suite's words, two more for a later stop and a wide next step (e8d65c883) |
| 3 | Pass 1's `held:` for the kept counts stale since `read` counts the rows read; the names read's check reachable by no hook | mutant | both recorded as held by no row (e8d65c883) |
| 4 | Pass 3's bound reply said "no one entity passed the rows left on its own", never measured (a frontier's rows are counted together) | run-it | said as counted together, no entity named (be223dc59) |
| 4 | Pass 3's "ask from an end's neighbour" looped back to the same bound, or gave a path longer than the shortest and over the cap | run-it, walkthrough | taken out: an end past the rows left is said with no next step (be223dc59) |
| 4 | Pass 3's split was hedged and gave no caps, where a one-entity frontier is on every path and the halves join into a shortest path | walkthrough | said so with each half's max_hops, the row following it at those caps (be223dc59) |
| 4 | After a retry, the rows left read as the budget less both searches' rows | run-it | `stoppedAt.left`, named in each line (be223dc59) |
| 4 | Seven claims false (the link's direction, the refusal's order, the hub, the first measurement's budgets, 313 ms, two store comments, the interface doc) and ten wider than measured | cold-read, run-it | each corrected, two commits' wider `held:` tags recorded (be223dc59) |
| 5 | The retry, `changed`, the read's limit and check, the names check and a second statement for the links existed only because the search read the graph step by step | run-it, cold-read | one REPEATABLE READ READ ONLY snapshot and each link from the search's rows, a reader's prototype, the maintainer's choice; the same answers on 1,200 random-graph questions and 580 pairs at a million thoughts (2c3762e17) |
| 5 | At a million thoughts the split a bound named found the path 0 times in 34, and no random pair stopped at one entity; `over` was false only during a race | run-it | `stoppedAt` dropped, the maintainer's choice: a bound names no next step (2c3762e17) |
| 5 | The found reply quoted both ends' names before its notice | cold-read | the ends by id in the head (2c3762e17) |
| 5 | A bare entity is answered by id, as the entity tool answers it | run-it | recorded, SMD-5348 to prune it (2c3762e17) |
| 5 | The bound rate at three hops was one in fifty from five runs; more runs pool to one in thirty | run-it | the rates and costs from every run at a million thoughts (2c3762e17) |
| 5 | Once links came from the search's rows, no row held a link's highest confidence | mutant | a hop stated twice, written in either order (2c3762e17) |
| tidy | [38]'s section title still described the retry and `changed`, which pass 5 removed | cold-read | the title says what the rows test: a write while the search runs not seen, a lost connection (the commit after 7fc44baf7) |
| tidy | The README said a warm p95 of tens of milliseconds and the description a hub rate of one in four or five, where the record's runs give 23 to 331 ms and 2 to 7 in 20; the refusal's "naming the one that is no uuid" left out that REST gives no `id` for it | cold-read | each said as measured or as the code does (the commit after 7fc44baf7) |
| tidy | "016's indexes answer every read" and "counted no further than the rows left" were wider than the code; the larger cap's condition and the bare entity were missing from the README and record | cold-read | each said as the code does (the commit after 7fc44baf7) |
