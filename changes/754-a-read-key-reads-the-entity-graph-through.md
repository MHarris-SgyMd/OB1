# 754. A read key reads the entity graph through the REST core and MCP: PR 1 (SMD-2993)

PR 1 of SMD-2993's three, as the maintainer chose on 2026-12-13: the reads first (this PR), then the entity listing with its counts (PR 2), then a bounded path between two entities, measured before it ships (PR 3). SMD-2140's port of the atomizer waits on the three, and then ports whole.

**What changed.**
- **Two read operations**, wired as every core read is: the tool list (`tools.ts`, `tools.json` regenerated), the specs, the dispatch table, the routes, the store's calls, the reply's words and the MCP server's words. The REST client is regenerated. No migration: they read 016's `ob1_entities`, `thought_entities` and `ob1_entity_edges`, with 162's `mention_role`.
- **`thought_entities(id, after?, limit?)`** reads a thought's mentions by 016's primary key, the confidence descending, then the entity's id, with the thought's trust: an ingested thought's entities are a model's reading of outside text, and the MCP text says the ingested notice before them. Its cursor carries the thought, so one passed with another thought is refused (`REFUSED_CURSOR`, `filters`).
- **`entity(id | name, type?, role?, extraction_key?, after?, limit?, neighbours?)`.**
  - **The entity** is its id, type, name and first and last sighting. Not its aliases: `forget_thought` (139) leaves an entity the aliases a forgotten text gave it, so serving them would serve the forgotten words to any read key. Its name has the same gap (a forgotten text's form, after a merge its words), which only `forget_thought` can mend: SMD-5255.
  - **By name** it calls 016's `normalize_entity_name` and probes the `(entity_type, normalized_name)` key once per type, so the unique index answers each probe, and `merged_from` through its GIN index (`@>`). Per type it resolves a name as the writer does (`record_thought_entities`): the entity a human merged the name into comes before one whose own name it is, so the read finds the entity a mention of that name is written to. An early version had the order the other way; [36] now records a mention through the writer and reads it back by name. The type asked is the one the name was filed under: the entity gate files an identifier-shaped person or place as a project or tool, which the description and the not-found words say.
  - **Its thoughts** are newest first, an undated thought first, in 001's index order as `list_thoughts`' newest. An entity on few thoughts is paged by sorting its mentions; one on many, by walking the thoughts (Cost, below). Each window of the walk reads its own last thought, where the next starts, in its own statement. The cursor carries the entity, the role and the pass, so one passed with others is refused.
  - **Its neighbours** are 016's edges from both ends, grouped by the other entity, the relation and the direction, the names joined after the limit. Support is the count of edge rows, one per thought, until SMD-2248's `edge_w` exists.
- **The refusals:** `REFUSED_ENTITY_INPUT` (400; neither or both of id and name, or a type beside an id), `ENTITY_AMBIGUOUS` (400, `types`), `ENTITY_NOT_FOUND` (404, `id` when the one given is a uuid; any other text rides the words alone).
- **A total is never below its page.** The count and the page are two statements, so mentions written between them could leave the count short of the page; the reply takes the larger.
- **The MCP value** carries ids, types, roles, confidences, counts, times, the two cursors and pass keys (`extractionKey`, held to `pass-key.ts`'s rule). An entity's name and a thought's title ride the text alone, quoted on one line.
- **Docs.** `server-portable/README.md` gains "The entity graph, read". The mentions section, and `record_thought_mentions`' description, no longer say nothing reads the mentions back.

**Why.** SMD-2922 decided on 2026-10-14 that entity-graph reads are core operations. Stable holds 26,737 entities, 88,212 mentions and 77,180 edges (2026-12-13), and nothing a client can call read them. SMD-2140's audit, SMD-2143's wiki batch and the GUI's graph views wait on them.

**Held.**
- test-rest-sql [36], on Postgres through both doors: each operation's REST answer, rendered, is the MCP reply, text and value; the order, the paging and each cursor's refusals; the superseded label; the filters; a name in another case, by id in capitals, and by a merged name; a name under two types refused, and read with a type; the neighbours from both ends; a walk by cursor reading each thought once while one mentioning the entity is captured; a read key reads both and a capture key is refused.
- test-server [23g]: the words page by page and for each refusal, an ingested thought's notice among them; the value carrying no name, alias or title; the cursors read back and refused; the core refusing what does not go together, and a cursor of another shape or filters, before the store is asked.
- test-rest-sql [36] for the walk: it is forced and must give the sort's pages, by whole windows, by windows of two that hand a short page to the sort, by windows of two walked on, and under a role. A page of one over two undated thoughts and a dated one, by the sort and by the walk. A name merged into one entity while another holds it as its own reads as the writer wrote a mention of it.
- test-rest-sql [36] for review pass 1: a backdated thought written into a window of the walk, or one of it deleted, before the next window's statement, the page neither repeating one nor skipping one (it fails on the two-statement walk: [10,9,8,8,…] and [10,9,7,…]); an ingested thought's trust and notice through both doors; an id that is no uuid refused with no id among its facts through either door.
- test-rest-sql [36] and test-server [23g] for review pass 2: the race row asserts its two writes ran and that no other thought sits in its windows; a walk past its budget hands the page to the sort, the same page; a total read below its page, from a stubbed store, is the page's.
- test-rest-sql [36] for review pass 3: the server's own plan choice, its thresholds lowered to the suite's size, takes the walk page by page as the sort, and the sort for a share below its threshold or a budget too small to fill the page.
- test-mcp's tool order, test-client's sample per operation, and test-rest's route and OpenAPI checks.
- **58 mutants**, each caught by a row of its own (`~/.cache/smd2993/pr1/mut/`), cut to the two sections after their baselines passed. The first run left four alive, and each showed a test without teeth: a total read from a page one larger than it; a cursor never on an undated thought; one undated thought only; and every neighbour fitting the page, so an inner order was hidden by the outer. One more was caught by a crash, not a row. Review pass 1's run (`mut/pass1/`) left one more alive: the undated run's window order, caught before only when a random id fell right, now held by windows of one. Each now fails its own row.

**Cost.** It was measured on synthetic graphs of stable's shape, the second scaled to a million thoughts. Stable's shape, measured 2026-12-13: per thought about 5 entities, 16 mentions and 14 edges; its busiest entity is on 1,944 thoughts (36%), and its largest thought has 700 mentions. The synthetic graphs are heavier at the top: their busiest entity is on 61% and 41% of thoughts.
- **The bench** is `~/.cache/smd2993/pr1/bench.ts`, timing the store's calls on the final code. Each figure is the median of 25 runs at stable's size and of 10 at a million, warm, after five runs had turned each prepared statement generic.
- **The logs** are in `~/.cache/smd2993/pr1/bench-pass3/`: `stable-size.log` and `1m-vacuumed.log`, with the head they ran on in `head.txt`.
- **Entities whose mentions sit among old thoughts** come from review pass 2's benches, run again in the same directory on the final code (`adv-1m.log`, `adv2-1m.log`). Their mentions are not spread evenly in time, as a real brain's are not, and their first five runs per connection are counted.
- **Entities near the walk's thresholds** come from review pass 3's bench, `walk3-1m.log`: the plan chosen against the forced sort, at pages of 21 and 101 and three depths.

| Read | 5,405 thoughts (busiest entity on 3,292) | 1M thoughts (busiest on 414,390; 464,631 neighbour groups) |
| --- | --- | --- |
| A thought's entities, a typical thought / the largest (700) | 0.7 / 1.4 ms | 1.1 / 2.0 ms |
| An entity by name (one type or two) / by id | 0.9–1.2 / 0.3 ms | 5.6–6.5 / 0.4 ms |
| A typical entity, a page with 20 neighbours | 1.5 ms | 1.8 ms |
| The busiest entity, a page of thoughts (first, middle, last) | 5.8–9.0 ms | 11–14 ms |
| The busiest entity, a page filtered by role | 3.8 ms | 293 ms |
| The busiest entity, a page with 20 neighbours | 16.4 ms | 2.4–3.8 s (two runs) |
| An entity on the oldest 4,000 / 12,000 thoughts | — | 6–21 / 23–35 ms (first version: 443–552 / 0.7–1.8 s) |
| An entity near the walk's thresholds (10,000 to 30,000 thoughts), the plan chosen against the sort | — | 0.96–1.04 of the sort where the sort is chosen; 0.10–0.14 where the walk is |
| Ten worst-case calls at once, and another key's read beside them | — | 0.83 s wall, the other read 1–655 ms (first version: 4.8 s, and 342–2,500 ms) |

- **The first version** sorted every mention of an entity for each page. At a million thoughts that took 2.2 s for the busiest entity's page, and 7.8 s with neighbours (logs `bench-1m*.log`). The maintainer's word was to fix the page here and leave the neighbours to SMD-2248.
- **The fix.** An entity on at least 5,000 thoughts and 1% of the brain (the planner's estimate) is paged by walking the thoughts newest first by 001's `created_at` index, a window at a time, probing each on 016's primary key. A window that reads fewer thoughts than it holds has reached the end of its run; a page still short after four full windows of a run (`ENTITY_WALK.windows`) goes to the sort, so the answer is the same either way. [36] forces the walk, whole windows and windows of one or two, and requires each page to be the sort's.
- **Three more causes** came out of `EXPLAIN` on the million-thought brain:
  - The probe, written as a join, was hashed over every mention under the generic plan: 362 ms against 10. It is now a correlated subquery.
  - A filter clause given a null still named its column, which kept the count off an index-only scan: 280 ms against 15. Each clause is now present only when its filter is given.
  - The neighbours joined every group to its name before the limit. The names are now joined after.
- **Review pass 2** found two more costs, both for an entity whose mentions sit among old thoughts:
  - The walk probed four full windows of new thoughts, found nothing, then sorted anyway. It now has a budget of 0.2 probes a mention, and hands the page over past it. A probe costs about what a sorted mention does (1 to 4 µs against 2 to 6 at a million, review pass 3's logs), so a walk past its budget costs the sort and about a fifth more.
  - The sort's first five runs on a connection took a custom plan that walked every thought by time. The entity's mentions are now read first, in a materialized step.
- **Review pass 3** took the walk apart once more:
  - The walk is chosen only where its budget is expected to fill the page (budget × the entity's share of the brain ≥ the page). Chosen without the page's size, an entity on 10,000 to 22,500 of a million thoughts took the walk for a page of 100 and always handed it over.
  - The brain's size is estimated as the planner does (reltuples scaled to the table's pages now), and counted where the table holds no estimate: a freshly migrated brain, or a bulk load into one, until autovacuum's first ANALYZE, about a minute (a restore's index builds set the estimate). Read as none, it sent every entity, the busiest too, to the sort. The count runs only then: on an analysed table the plan never executes it (review pass 4, run).
  - A window orders and cuts on its own columns before reading any thought's text. Joined first, every match's text was read, and a window of 50,000's custom plan hashed every thought: 958 ms.
- **What stays.**
  - A role filter's count reads each mention's row, since the index has no role.
  - The neighbours group every edge of the entity: 2.4 to 3.8 s for the busiest at a million. That is commented on SMD-2248, whose `edge_w` the ticket names as support's source. A caller can pass `neighbours: 0`, as the description says.
  - On a table not yet vacuumed (a bulk load), an unfiltered count reads the rows too: 340 ms for the busiest at a million, until autovacuum sets the visibility map (`bench-1m-a.log`'s count line).

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The walk read where its next window starts in a second statement: a thought written or deleted in the window between the two repeated one on a page or skipped one that stands | run-it | each window reads its own last thought; [36] watches a store's statements and fails on the old walk (8c75312c3) |
| 1 | The entity read served aliases, which forget_thought leaves on an entity even where a forgotten text gave them: the forgotten words readable by any read key | run-it | aliases dropped from the read (8c75312c3) |
| 1 | An ingested thought's entities, a model's reading of outside text, came with no mark | run-it | thought_entities gives the thought's trust, and the MCP text says the ingested notice before them (8c75312c3) |
| 1 | ENTITY_NOT_FOUND's facts held the caller's id as given: REST answered the text, MCP's value null | run-it | the id among the facts only where it is a uuid (8c75312c3) |
| 1 | A name the entity gate retyped (an identifier-shaped person) was not found under the type its caller stated, and nothing said why | cold-read | the description and the not-found words say the type is the one it was filed under (8c75312c3) |
| 1 | The count and the page are two statements: a write between them could leave words saying none beside a page | cold-read | a total never below its page (8c75312c3) |
| 1 | The record's cost table came from runs no saved log held, one figure from another build, and the synthetic busiest entity shown as stable's | cold-read | both benches run again on the final code, the logs kept and cited, the columns named for the synthetic graphs (8c75312c3) |
| 1 | The words claimed no table was named, left out that both reads need 162, that role and extractionKey echo the filters, and that neighboursTotal is null for none | cold-read | said in the descriptions and the README (8c75312c3) |
| 2 | An entity whose mentions sit among old thoughts cost 0.5 to 1.8 s a page at a million: the walk probed four full windows and sorted anyway, and the sort's custom plan for its first five runs walked every thought by time | run-it | the walk's budget of about the sort's cost; the sort reads the entity's mentions first, materialized: 7 to 34 ms (aee49d4ea) |
| 2 | Neighbour names, which may come from outside text, carried no mark where the entity's thoughts did | run-it | a mark on the neighbours' heading (aee49d4ea) |
| 2 | The race row passed whether or not its writes fired, and a thought dated among its windows would take its teeth quietly | cold-read | it asserts the writes ran and its windows hold its notes alone (aee49d4ea) |
| 2 | Nothing held the floor on a total below its page | cold-read | a stubbed store's row, and two mutants (aee49d4ea) |
| 2 | The record said one short window hands a page to the sort, and the words said a capture during a walk is always newer | cold-read | said as the code does them: four full windows, and a backdated capture read in its turn (aee49d4ea) |
| 2 | The entity's name, like its aliases, can be a forgotten text's; no read has a time or concurrency bound; oneLine passes invisible characters | cold-read, run-it | Not taken, each a ticket: SMD-5255, SMD-5256, SMD-5257 (aee49d4ea) |
| 3 | The walk was chosen without the page's size: an entity on 10,000 to 22,500 of a million thoughts took it for a page of 100 and always handed the page to the sort | run-it | chosen only where its budget is expected to fill the page: 0.96 to 1.04 of the sort where the sort is chosen (a85910b46) |
| 3 | A thoughts table never analysed read as no thoughts, and every entity, the busiest too, went to the sort | cold-read | the size estimated as the planner does, counted when never analysed (a85910b46) |
| 3 | A walk window read every match's text before its cut, and a window of 50,000's custom plan hashed every thought: 958 ms | run-it | the window cuts on its own columns, then reads the page's thoughts (a85910b46) |
| 3 | The budget's reason claimed a probe costs five sorted mentions; every log shows about one | cold-read | said as measured: the budget is a fifth of the sort's cost (a85910b46) |
| 3 | No row took the walk through the server's own choice: turning the walk off passed every row | cold-read | a row with the thresholds lowered; four mutants of the choice fail it (a85910b46) |
| 3 | extraction_key was said to keep all a source stated, though another pass's standing row holds the thought; support's meaning would change under edge_w; first and last seen are the brain's record times; the paging hint left out neighbours: 0; a wrong key matched nothing unsaid; an entity id and a thought's mixed with no hint | walkthrough | the descriptions, the README and the reply's words say each (a85910b46) |
| 3 | Thoughts sharing one created_at are read whole by a page that reaches them, list_thoughts too | run-it | Not taken: SMD-5259, an index with the id (a85910b46) |
| 4 | The size estimate's count fallback was said to run on a table never analysed, a restore or a bulk load; it runs where the table holds no estimate, a freshly migrated brain or a bulk load into one, and a restore's index builds set the estimate | run-it | the comment and the record say when it runs, and that an analysed table never executes it (993ddcb67) |

**Not taken.**
- **Thoughts sharing one `created_at`** are read whole by a page that reaches them, since 001's index holds no id; `list_thoughts` pays the same. SMD-5259.
- **No migration.** No index on mentions by time, and no denormalised time in `thought_entities`: the walk answers the busiest entity in tens of milliseconds at 1M without one. Nor an index on `(entity_id, mention_role)` for the role filter's count.
- **No time bound or concurrency bound** on these reads, as on every read in the REST core: at a million thoughts ten worst-case calls slowed another key's read to 2.5 s (review pass 2, run). SMD-5256.
- **Invisible characters** (zero-width, private-use, Unicode tags) pass `oneLine` into every reply that quotes outside text, these reads' names among them: SMD-5257.
- **Neighbours are not paged.** The read gives the most supported, up to 100, and how many there are. A graph view that pages them is PR 2's or the GUI's to ask for.
