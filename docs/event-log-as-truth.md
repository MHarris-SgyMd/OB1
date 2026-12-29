# The event log is the source of truth (SMD-1997)

An architecture decision record. **Decided 2026-09-24: Daemonic Brain designates
`thought_audit` the write-side source of truth for a thought, and the `thoughts`
row a projection of it — a projection that keeps the table's name, the table's
DDL surface and the table's write functions, so nothing a vendored contributor
does changes.** Both gates the ticket set were measured open before the
decision: the replay reuses every vector by the key the schema records
(SMD-1998, `evals/README.md` § "Can the read model be rebuilt without
re-embedding the world?") and the write functions can append the event first
and project the row in the same transaction with an empty contributor delta
(SMD-1999, § "Does the extension contract survive the move?"). This page is
the decision, the shape it commits to, what it declines, and the path from
053 to it in three additive steps (SMD-2115, SMD-2116, SMD-2117). Step 2 is
migration 060 (SMD-2116): the three write functions append the event and one
projector writes the row, the audit trigger the check. Step 1
is migration 055 (SMD-2115): the capture event carries
the content and a backdating writer's `created_at`, the update event the
key's move, the rules are functions, and the backfill filled every capture
row on the dogfood log — the option of seeding a replay from the row store
is declined on that measurement. Amended 2026-10-13 (SMD-2928): the default
read over valid time labels a closed window rather than hiding the row, and
a valid-now read is opt-in ("Time"). Amended 2026-12-11 (SMD-3339): a
caller's statement of a thought's entity mentions is a fourth action on the
log, `mentions`, which the fold does not project ("The three verbs, as a
read").

The thesis the ticket filed under is **understanding is a fold, not a
column**: what the brain believes is the projection of every event to date,
so a better model is a replay rather than a migration, and "what did the brain
hold on that date" is a query rather than archaeology. The finding that made
this an evolution rather than a rewrite: at 053 Daemonic Brain had built about
two-thirds of an event-sourced system and not named it as one.

## The decision

1. **The log is the truth for the thought row.** Every capture, edit and
   deletion of a thought is one row of `thought_audit`, written before the row
   it describes; the `thoughts` row is derived from that event in the same
   transaction. From step 2 of the path there is one truth — the row is what
   its event says, checked by the trigger that used to derive the event.
2. **`thoughts` stays a table.** Not a view, not a table under another name
   behind a compat view. The community schemas run `ALTER TABLE thoughts ADD
   COLUMN`, `CREATE INDEX ON thoughts`, `REFERENCES public.thoughts(id)` and
   row-level triggers, and 053's own capture runs `INSERT … ON CONFLICT`;
   Postgres refuses every one of them on a view (measured: SMD-1999's C1 and
   C2 for the capture, C6 for the community DDL). The guard rail in
   `CLAUDE.md` — never alter or drop a core `thoughts` column, adding is fine
   — stands unchanged; this record adds one sentence to that bullet pointing
   here.
3. **The write functions are the projector.** `upsert_thought`,
   `update_thought` and `delete_thought` append the event and call one
   projector, `ob1_project_thought_event`, that writes the row. The audit
   trigger becomes the check under `ob1.projecting` and keeps appending for a
   raw write, so a community schema's or a backfill's write to the row is
   audited exactly as today.
4. **Read-your-writes by construction.** The projector runs inside the
   writer's transaction. There is no queue, no catch-up subscription and no
   window in which an agent reads a row its own write has not reached — the
   requirement the prior-art scan made hard (Tacnode's counterpoint: an
   eventually-consistent read model breaks an agent that writes then reads).
5. **The three verbs are a read, not a column.** Ingested, comprehended and
   expressed are determined, in that order of precedence, by columns the
   event already carries — `trust` (a ceiling the trigger enforces from the
   registry's kind; a payload can lower it, never raise it, and a key of
   unknown kind supports only a declared `ingested`), `origin` (the door —
   the in-tree writer's own name, not the payload's) and `action`; `stance`
   describes how a thing was asserted and decides nothing. A verb column
   would be a second declaration beside the columns that determine it, free
   to disagree with them and one more thing a payload could claim. What this
   decision fixes is the precedence; the middle term — which doors are a
   worker's — is undecidable until the door vocabulary lands (below), so the
   read cannot be written before it. The mapping is below.
6. **Everything derived is a projection with a recorded key, and the
   expensive ones are snapshotted.** The vector by `(content_fingerprint,
   embedding_model)` in a snapshot table the replay reads; the graph, the
   chunks, the proposals, the facets, the capture-time metadata and a page's
   generated sections (064) by the lineage rows SMD-1731 specifies. Nothing derived is authoritative; anything
   derived can be rebuilt; the rebuild is incremental by its key, never total.
7. **Two clocks.** Transaction time is the event's `created_at` and `seq`
   (050); valid time is its `valid_from` / `valid_until` (046). The as-of read
   over transaction time is the replay with a bound; the as-of read over valid
   time is a filter on the window (SMD-2011, SMD-1725). A contradiction closes
   a window; it does not delete.
8. **Deletion is real and forgetting is an amendment.** `delete_thought`
   removes the row (a tombstone event, the row gone); forgetting a thought's
   content from the log is the second named amendment of the append-only
   table (SMD-1723), by `thought_id` over every row that holds the text.

## What the schema already held at 053

The evidence the ticket collected, checked against the migrations:

- `thought_audit` (008) is append-only by trigger, written inside the mutating
  transaction, and since 046 (SMD-1730) carries who holds the key
  (`actor_kind`), the ceiling on the content (`trust`), the door (`origin`),
  what the write declared (`stance`, `cites`, `valid_from`, `valid_until`) and
  the claim it filed (`actor_context.claimed`) — "the log of record", in that
  migration's own title. 050 (SMD-1726) gave it an order (`seq`) and put the
  writer on the row.
- Every derived tier is already treated as disposable: re-extract (016,
  SMD-1879), re-embed (021, SMD-1021), re-label (SMD-1951), consolidate (029,
  proposes and never applies), the calibration ledger built as a read model
  (SMD-1809). Projection discipline, done one tier at a time.
- The snapshot key for the most expensive-looking projection exists on the
  row: `content_fingerprint` (003, 023) and `embedding_model` (021, SMD-1068).
- A change feed exists (`thought_changes`, 052); supersession and derivation
  (025) are replacement and lineage events already in the diff.
- SMD-1729, the claim-log program, is event sourcing under another name — its
  Phase 1 (1730 the event shape, 1731 lineage, 1732 the rebuild primitive) is
  this decision's substrate, and this record adds the three steps that make
  the thought row itself a projection (1d, 1e, 1f in that phase).

## What the two gates measured

**Gate 1 — can the read model be rebuilt without re-embedding the world?**
(SMD-1998, PR #142.) On the dogfood brain as found, 440 thoughts and 1.83 M
characters: a projection rebuild reuses **440 of 440** vectors by the recorded
key; 10 edits (simulated) recompute exactly 10; a comprehension-only change
(derived from the contract, not observed) recomputes no vector; the fresh
vector equals the cached one to within 2.2e-16 on the 21 sampled
rows and 1.1e-16 on the 7 window vectors; the worst case, a model bump,
re-embeds the whole brain in minutes on host Ollama — 8.4 by rows, 5.0 over
the 19 rows between the extremes, 7.6 by characters. The premise inverted: a full
re-extract of the graph costs about 4.5 hours one row after another (the 7B
extractor, median 36.9 s a thought; 5.1 hours under the 27B), thirty-two times
the re-embed — an order of magnitude rather than a digit, since the claim log
recorded those seconds under two workers while the embed sample ran alone.
The comprehension projections are the expensive ones, and their keys are the
weakest (the graph records an `extraction_key` and no fingerprint; the
capture-time metadata records nothing; the chunk rows record no recipe). And
the log was not yet the payload store: a capture row carried `metadata`, not
`content`, so the log alone held the text of 217 of 440 live thoughts.

**Gate 2 — does the extension contract survive the move?** (SMD-1999, PR
#150.) Two shapes prototyped across four schemas on a throwaway Postgres at 053
against one scripted set of writes, the criteria and the bar posted before the
run; the third reasoned from the first's measured surface.
**Option 2** — the functions append then project, the trigger checks — is GO:
every write returns what 046 returns; the log and the rows equal 053's on
every caller-visible column outside three additions to the event; the lock
orders of 033, 032 and 036 hold with the same locks in the same order; one
audit row and one claim per logical write; a capture is visible to a `SELECT`
and to the keyword search in the same session; the whole log replays into
rows equal to their copy on every column, the vector from the snapshot
included, bar four raw rows' NULL keys, which the projector fills.
**Option 1** — a view named `thoughts` over a renamed table with `INSTEAD
OF` triggers — is NO-GO twice: 053's functions fail every capture
(`ON CONFLICT` has no constraint to name on a view), and with option 2's
bodies behind it the community surface fails whole (`ADD COLUMN`, `CREATE
INDEX`, `REFERENCES`, a row trigger, and `xmax`, which `db/ingest-records.ts`
reads). Row locks work through a simple view; the DDL surface is the
obstacle. Option 3 (a projection table beside a compat view) shares that
surface. The cost is the round trip: medians between 0.5 and 1.9 ms in a
laptop container, the ratio between ×0.65 and ×1.8 across fourteen timed runs
plus one edit run at ×3 under load — the noise exceeds the effect.

## The event

One row of `thought_audit` per write to one thought. The columns, and where
each came from:

| Column | Meaning | Since |
| --- | --- | --- |
| `thought_id`, `action` | the aggregate and the verb on it: `capture`, `update`, `delete` | 008 |
| `diff` | capture: the creating metadata — and, from step 1, the **content** and a backdating writer's **`created_at`**; update: before/after of what changed — and, from step 1, the **key's move**; delete: the previous content and metadata in full | 008, 025, SMD-2115 |
| `actor_name`, `canonical_agent_id`, `author_session_id` | who, as the key's name, the registry's id, the session | 008, 010 |
| `actor_kind`, `trust` | who holds the key (`operator`, `agent`, `ingested`) and the ceiling on the content, the same three words, never above the kind; a raise is clamped and filed in `actor_context.claimed` | 046 |
| `origin` | the door — the server, integration or worker the write came through | 046 (SMD-1541's `via`, promoted) |
| `stance`, `cites`, `valid_from`, `valid_until` | what the write declared: `stated`, `retrieved` or `inferred`; the thoughts it rests on; when the fact was true in the world | 046 |
| `source` | the row's own `metadata.source`, one vocabulary | 008, narrowed by 046 |
| `created_at`, `seq` | when the system learned it (one value per transaction) and the order it was written in | 008, 050 |
| `backfilled_at` | the one amendment the immutability gate allows, stamped | 046 |

Three things were added to that shape by the decision and nothing else,
because the differential in SMD-1999 held every other column equal: the
content on a capture (gate 1's finding); the row's `created_at` on a capture
when the writer set one — the ingester backdates a record to its own time, and
without it every ingested record replays at the write's clock; and the key's
before/after on an update — 018 sets `content_fingerprint` NULL for a text
another row already holds, a decision a replay cannot re-derive from the
content. The log grows by the corpus: 1.83 M characters of text beside a
4.3 MB audit table (table and TOAST) on the dogfood brain at gate 1's
census. 046 chose the partition key (`RANGE` on `created_at` by month) and
did not apply it; SMD-1697's bench decides when, and SMD-1947 benches
055's census and backfill at a million rows.

### The three verbs, as a read

| Verb | What it is | Read as |
| --- | --- | --- |
| **Ingested** | an external observation handed in through an adapter (SMD-1867's contract; `db/ingest-records.ts`, `db/sync-linear.ts`) — source-faithful, with its observed-at and its trust | first in precedence: `trust = 'ingested'` (an operator's key handing in a page is `actor_kind = 'operator'`, `trust = 'ingested'` — the case that settled two columns in 046). The trust comes from the key's registered kind or a declared lowering, never from the door: the ingester and the board sync declare none, so their rows read as Ingested only once the operator has classified their keys (`set_agent_kind`), which 046 makes the operator's act |
| **Comprehended, on the row** | the brain's own cognition landing on the thought row: a supersession or derivation pointer (025, 029's accept), a kind label (SMD-1951); a re-embed's vector flip is one until step 2 and a projection refresh with no event after it | second: `action = 'update'` from a worker's door — `origin` names it and the sub-type is the door. Not executable today: no column says which door is a worker's, and each writer passes its own string — `consolidate`, `db/reembed.ts`, `db/sync-linear.ts`, `ingest-records`, the servers' names, and `backfill_thought_actors`, a SQL function's own name set as its `via` by 050 — while the labelling pass left none. A normalised door vocabulary is the gap this read needs closed (below, "Not decided here") |
| **Expressed** | a direct capture or edit by a person or an agent: "I assert this" | otherwise: `action in ('capture', 'update')` — and since 162 `mentions`, a caller's statement of a thought's entity mentions — from a server's door, `trust in ('operator', 'agent')`; the `stance`, when declared, says how it was asserted (`stated`, `retrieved`, `inferred`) and moves the verb not at all |
| **Comprehended, off the row** | extraction (entities, edges), chunking, proposals, calibration, a page's generated sections (064), the judge's relations (084) | not rows of this log — projections with their own lineage row in `derivations` (migration 061, SMD-1731: `input_ids` and `input_fingerprints`, `recipe` with its `deterministic` flag, `artifact_kind`, `produced_by`), written in the transaction that writes the artifact; `rebuild_derived` (migration 063, SMD-1732) walks them forward from an input — re-deriving what the database can, handing the rest to the leased workers with the reason marked on the row, deleting a row whose artifact is gone, and listing the derived prose it cannot reproduce |

A tombstone carries no verb of its own: the delete is the end of the
aggregate, and the verb of the thought is the verb of the write that made
it.

Why the fourth row is not in `thought_audit`: the log is the log of one
aggregate, the thought. An extraction reads a thought and writes entities and
edges; it is a derivation with inputs and a recipe, and gate 1 measured it as
the projection whose rebuild is dearest and whose key is weakest — what it
needs is the lineage row that names its input's fingerprint and its recipe,
so that a rebuild is a walk from the changed input, not a fold of a second
log. `thought_sources` (053) is the ingested payload itself with its
`canonical_hash` beside it — the shape every projection's key should copy.

**Amended 2026-12-11 (SMD-3339, migration 162): one off-the-row write is
named on the log.** A caller who states a thought's entity mentions through
`record_thought_mentions` (the REST core's operation of the same name, over
REST and MCP, came with SMD-3339's second pull request; the vendored repair
and authorship scripts' ports onto it
are SMD-2140 and SMD-2141) appends one event, action `mentions`, under
its key, when the set it states moved: the entities added, removed and
re-stated with another role or confidence, by id, type, name, role and
confidence. The maintainer chose the log over the lineage row alone, which
still records the pass (`derivations`, produced_by `source:api:<source>`).
The rule above stands for everything a worker derives — an extraction, a
chunking, a proposal stays off the log — and the log stays the log of the
thought: a `mentions` event moves nothing on the row, the fold leaves it out
(`ob1_thought_events_in_order`), the projector would refuse it as an action
it does not know, and a forget redacts its entity names and nulls their ids
(`ob1_audit_redacted_diff`): an entity another thought still mentions
outlives the forget, and its id would name it again. What it changes is
every reader of "the newest event of any kind": a thought's version seq
(claim-validity row 7 already reads it so), the sleep passes' newest live
write, and the priority review's activity on a thought all count it, as a
caller's statement about that thought. The verb is Expressed: a key stated
it, at the trust its kind gives.

## The write path

At 053 the row is written first and the trigger derives the event from
`OLD` and `NEW` afterwards: the log describes, it does not decide. From step 2:

1. The function takes the locks it takes today, in the order it takes them —
   036's supersession lock, 033's advisory lock on the fingerprint, 032's row
   lock; `update_thought` takes all three, `delete_thought` the first and
   last, `upsert_thought` the last two.
2. It computes the event (`ob1_thought_diff`, 046's diff rule as a function)
   and appends it (`ob1_append_thought_event`, 046's trigger tail: the kind
   from the registry by the envelope's agent id or the key's name, the trust
   ceiling, the door, the claim filed, 046's late gate).
3. It calls `ob1_project_thought_event(event, vector, model, replay := false)`,
   which writes the row: capture → INSERT with the event's `created_at` when
   it carries one and the event row's own otherwise (never the clock of a
   replay), update → UPDATE by the event's afters, delete → DELETE. The
   projector announces itself in three settings — `ob1.projecting` (the
   event's id), `ob1.projecting_thought` (the row it writes),
   `ob1.projecting_replay` — runs 050's stamp under the amendment setting,
   clears `ob1.event` (046's rule against a raw write in the same transaction
   inheriting an earlier call's stance), and before it returns clears the
   three and restores `ob1.actor_amend` and `ob1.cited_delete` to what they
   were: a raw write later in the same transaction meets the appending arm,
   not the check.
4. The audit trigger fires as today and, seeing `ob1.projecting`, **checks**
   instead of appending: the row must be the event's AFTER image (a subset
   rule for the key, a live-only rule for the vector's presence) and must not
   have moved a column the event does not name; a mismatch is SQLSTATE
   `OB002` and the transaction fails. Outside `ob1.projecting` the trigger
   appends as 046 does — a raw write is audited, never refused.

**A projected write cascades, and the check has a rule for it.** A
tombstone's `ON DELETE SET NULL` (025) moves every successor's pointer and
042's guard bumps a citing thought's stamp, all under the delete's
projection. The rule that measured right: a bump (an empty diff) is nothing;
a successor's nulled pointer is appended as its own update event live (as 046
does today) and skipped on a replay, since the log already holds that event
and will replay it; anything else refuses. The check compares the event's
AFTER image rather than its before/after pair, so a cascade that pre-applied
part of a later event still verifies.

**A vector onto a row that has one is a projection refresh, not an event.**
`ob1_refresh_thought_vector` writes the vector and its label under
`ob1.projecting = 'vector'`, appends nothing and leaves `updated_at` alone —
its stamp is the snapshot's `taken_at`. Today's re-embed goes through
`update_thought`, bumps `updated_at`, and so reads as a change to a caller
holding an `if_unchanged_since`; the decision treats that as the defect. The
snapshot is fed by a trigger on the row store; step 2 makes it record live
writes only (under `ob1.projecting_replay` it does nothing, so a fold never
moves a `taken_at` — the prototype's trigger had no such exclusion) and seeds
it once from every row holding key, model and vector. A raw writer's vector
enters it like any other, since the row store is what the snapshot trusts
today. What the seed buys, exactly: one pair per thought, for its current
text. A fold lands each thought's capture text first and its later texts
after, so an edited thought misses at capture and hits at its final text;
the fold calls no provider — a miss leaves the vector NULL or keeps the one
before, as the prototype did — and after the fold each thought's final
text has the vector the seed held for it, the thoughts with an 018 NULL key
or no vector re-embed under 015's pass as they would today. Gate 1's reuse
holds for every thought's final text, not for the intermediate states the
fold passes through. The fold's input is the log AND the snapshot: a fold
into a tier on another server copies both (step 3 owns the copy), and a
dump of the log without it is a dump that re-embeds.

**"No event, no write" — the deltas against 053, accepted.** SMD-1999's
record (`changes/smd-1999.md`) named four and its bodies' header
(the prototype's `option2-functions.sql`, retired with 060) a fifth; the decision
takes all five: an
identical re-capture no longer bumps `updated_at` (053's `ON CONFLICT DO
UPDATE` does — a write that changes nothing is not a write; `thought_changes`
and `if_unchanged_since` read the log and the row's stamp, and neither should
move); an edit whose patch changes nothing writes nothing — no row, no bump —
where 053 bumps `updated_at` and records no audit row; a vector refresh
leaves `updated_at` alone (above); `update_thought`'s stale-read refusal
stands and its second check in the UPDATE's own WHERE, unreachable under the
row lock taken first by 046's own argument, goes; the 2-argument
`upsert_thought` takes the row lock the other forms take, under the same
advisory lock.

**The log is faithful, not corrective.** A raw content edit that leaves 018's
key stale replays with the key still stale and the stale vector kept; from
step 1 on, a key the event does not move stays, and a vector the event does
not flip stays unless the snapshot holds one for the new text. Two things a
replay fills. A raw insert's NULL key — 003's rule lives in the functions,
and a raw insert never had it. And the key of an update event written before
step 1, which carries no key move (that is one of the three additions): for
those the projector derives the key from the content it lands under 018's
own rule — NULL when another live row already holds it, since 003's partial
unique index admits one holder — and counts them; this is SMD-2117's arm,
the prototype kept the row's key. A replayed tombstone never refuses
(042's guard runs in detach mode; the citations are a projection rebuilt
apart). A projector that
corrected the log on the way would make the row disagree with its event and
the check would refuse it; that is the point of the check.

## Projections, their keys, their rebuild

| Projection | Table | Key it records at 053 | Rebuild | What the decision requires |
| --- | --- | --- | --- | --- |
| the thought row | `thoughts` | `id` — it is the aggregate | the fold: replay the log through the projector (SMD-2117) | steps 1–3 |
| the vector | `thoughts.embedding`, `embedding_model` | `(content_fingerprint, embedding_model)` — recorded; the prompt template and the requested width ride on the model name by convention (`db/config.mjs`'s `EMBEDDING_PROMPTS` and `KNOWN_MODEL_DIMS`) — code, not data, so a template change under one name invalidates every vector with the key unmoved, and gate 1's cosine bar is the check for that | from the snapshot by key; the fold calls no provider — a miss leaves the vector NULL or keeps the one before (the prototype's rule), and 015's re-embed fills a final state the snapshot lacks afterwards | `ob1_embedding_snapshot (content_fingerprint, embedding_model) → embedding, taken_at` was the prototype's table; step 2 added the one-time **seed** from every row holding all three (without it a fold wipes the rows the vectors sit on and every thought re-embeds), the replay exclusion on the feeding trigger, and `dims` beside the row (SMD-2116). The seed holds each thought's current text, so gate 1's reuse holds for every thought's final text after a fold, not for the intermediate states; the recipe on the lineage row — landed by 061 (SMD-1731): a `vector` row per thought, model and width, written by a trigger on every live write of the row store |
| the chunk rows | `thought_chunks` | the parent's label vouches (022); no recipe of their own | re-chunk, re-embed the windows | the recipe (tokens, overlap, threshold, the blurb model and its prompt's hash) on a lineage row — landed by 061 (SMD-1731): a `chunks` row per set from the writer's envelope, dropped with the set |
| the graph | `thought_entities`, `ob1_entities`, `ob1_entity_edges` | `extraction_key` — half a key: no fingerprint of the input | re-extract from the surviving input — the dearest projection (hours, not minutes) | the input's fingerprint beside the key — landed by 061 (SMD-1731): an `entities` row per (thought, key) storing the fingerprint the writer checked and the recipe (model, prompt version and hash, the windows); a "done" keyed by the payload's fingerprint, not by the pass (gate 1's staleness pattern), is the read over that row |
| capture-time metadata | `thoughts.metadata` (`type`, `topics`, `people`) | none — no model, no prompt version | re-run the extractor | a lineage row from the fifth producer — landed by 061 (SMD-1731; SMD-1254's model label is this row): a `metadata` row when the server's extractor tagged the row, its model, prompt version and hash; none for tags a caller sent, and none backfilled — nothing on a row from before 061 says who tagged it |
| supersession proposals | `supersession_proposals` | `older_fingerprint`, `newer_fingerprint`, `judge_key` — recorded | re-judge on a key change | none; the shape to copy — and a `proposal` lineage row beside it since 061, both fingerprints as the row takes them and the judge's recipe |
| the facets | `thought_facets` | derived from `thought_sources.canonical` (053), whose `canonical_hash` is beside it | re-derive from the canonical | none; the shape to copy |
| the change feed | `thought_changes` (052) | a read over the log | none — it is the log | reads a capture's head from the event (SMD-2117) |
| a page's sections | `page_sections` (064, SMD-1812) — the page itself is a thought whose content is the render, so the page is the aggregate's own row | a generated section: `section` lineage row — the evidence at the fingerprints read, the generator's recipe (`generation_source`, `deterministic` false unless declared); a human's section: none — it is an assertion, not a derivation | re-run the generator over the evidence, through `write_page_section`, which parks on a human-owned section rather than overwriting it | landed by 064 with the store: the row written in the section's transaction, a generated write without evidence refused, a parked draft carrying its evidence's fingerprints as generated from, a manual write that moves the body dropping the row and emptying the recipe, preflight's `lineage` check counting sections carrying a recipe without one |
| `node_state` | 058's functions (SMD-2074) over two tables 068 stores (SMD-2256): `ob1_ticket_head` (each issue key's head and its status) and `ob1_superseded_by` (each thought's newest successor), kept current by statement triggers on `thoughts`, and a third 071 stores (SMD-2267): `ob1_source_gate` (each source row's system and whether its thought states a known status — the gate), kept current by triggers on `thought_sources` and `thoughts`; the dependency columns read a ticket's links by index from the ids asked for — graph-centrality and search's opt-in `prefer_current` (059) read it | none — `metadata.status_type`, the lossy scalar, is read as it stands | `ob1_rebuild_node_projection()` and `ob1_rebuild_source_gate()` recompute the three tables from the rows, `ob1_node_projection_drift()` checks them — the heads and superseders against 058's formulas, the gate against its per-row rule; the fold of status transitions from the log can feed `ob1_ticket_head`'s status (not `ob1_superseded_by`, which orders by `created_at`, a move no update event carries), and with the link facets replace `node_dependencies()`' gate | the first read-model fold to build on this log; its signatures and its tables are what the fold keeps |

The rule the table applies: a projection's key names everything its value is
a function of — the input's fingerprint and the recipe — or the rebuild
cannot be incremental. The vector is the worked example that already holds;
the graph is where the discipline pays first (gate 1: thirty-two times the
cost, an order of magnitude rather than a digit; half the key). `node_state`
is the first fold to build because it is small, its want already measured
(SMD-1994: 11 of 16 High-priority OB1 issues — 69% — Done or closed and ranked
identically to live work; 136 of 330 — 41% — Done across the whole board)
and it reads status from the scalar the log replaces
(`metadata.status_type` is the lossy overwrite; the transitions are in
`thought_audit` since 046). Its read form has landed ahead of the fold:
migration 058's `node_lifecycle()`, `node_dependencies()` and `node_state()`
state the rules once for graph-centrality and search, over the scalar as it
stands, and 068 stores the heads and superseders they read, fed by triggers on
the row store (every writer reaches it, raw ones included, and the log carries
no `created_at` move), and 071 the gate beside them — so the fold can feed the
heads' status and the gate's, which reads a source row's own status, under
unchanged signatures; the superseders stay fed by the rows.

## Time

Two clocks, both on the event. **Transaction time** — when the brain learned
it — is `created_at` (one value for every row a transaction writes) with
`seq` as the tiebreak (050). **Valid time** — when it was true in the world —
is `valid_from` / `valid_until` (046), declared by the write, nullable and
honest about it. Zep/Graphiti's four timestamps are these two pairs.

The **as-of read over transaction time** is the replay with a bound: fold the
log in its order — `seq` since `ob1_config.audit_seq_exact_since`, `(created_at,
seq)` before it (055's rule, `ob1_thought_events_in_order` since 060; never the
clock alone, which inverts a row's history when an older transaction wins the
row lock later) — to the last event at or before the time asked, and the rows
are the brain as it stood — the same code as the rebuild,
`db/fold.ts --as-of` (SMD-2117; `db/test-replay.ts` is the query-log replay
gate of SMD-1295, so the fold takes a name of its own), into a working tier
or a named schema, never over the live rows. The bound is the pair and
`created_at` comes first: `seq` alone is exact only for rows written after
050 (the rows before took theirs in heap order at the ALTER, which 046's
backfill and VACUUM had reordered), as 050's own comment says. The **as-of
read over valid time** is a filter on the window, on the row or the facet,
which SMD-2011 wires: a supersession closes the older thought's `valid_until`
at the newer one's observed-at instead of flagging it, `valid_at` returns the
state believed true at a time, and a fact with no known end has an open
window. The two answer different questions and both are answerable because
both axes are stored; a read that hides rows by either clock says how many it
hid (SMD-1725). The default read hides a row by neither clock: a thought whose
window has closed is returned labelled, the rule supersession has followed
since 025, whose measurement moved topical MRR by +0.000 when superseded rows
were excluded. SMD-2255's eval scored exclusion 0.000 on its PREVIOUS class,
the questions whose answer is the older version, and 059 shipped
`prefer_current` opt-in; a valid-now read is opt-in the same way.

**As built (SMD-2011).** The window is on the row (179), and sleep's window
pass closes it where a pointer names it, not the write that sets the pointer: at
the earliest start (`valid_from`, else `created_at`) among the thoughts naming it, never before
the thought's own start. The search and list reads and `fetch` label it
(183: `window`, `⚠ Expired`), and `search_thoughts` and `list_thoughts` take
`valid_at` (mark each result that did not hold then, `notValidAt`) and
`valid_now` (leave those out, counted as `hidden`), at a time or now. What the
valid-time read answers, and what it does not:

- **It reads valid time, not when a supersession was written or accepted.**
  A window closes at the superseder's own start, so `valid_at` at a time
  before the newer thought was captured gives the state before it, whenever
  the pointer was set. A pointer onto a newer thought (an older thought
  re-pointed at it, or a late accept) closes that thought where it opened: a
  window of no length, which holds at no time.
- **An end a writer states** (187: `capture_thought`'s and `update_thought`'s
  `valid_until`) is kept in a column of its own, `stated_until`, and the window
  closes at whichever comes first, that end or the earliest superseder's start;
  a cleared pointer reopens it to the stated end. The write that states it sets
  the window with it, no pass needed. A start stated after the end moves the end
  with it. A fact that ended before its capture, with no start stated, has an
  unknown start (`from` null) and is taken to have begun.
- **The lag.** The window a pointer closes, closes when the pass runs (each idle poll and each
  period's start), not with the write. Until then a thought superseded since
  holds under `valid_now`, so "the valid-now filter alone gives the current
  state" holds once the queue is drained. With sleep off no pointer closes a window.
  Preflight's `window pass` row warns when a queued thought is a day old.
- **Which successor.** The window closes at the earliest-starting superseder
  (`closedBy`), while 068's `ob1_superseded_by` names the newest
  (`supersededBy`); the labels give both.
- **Transaction time of a close.** The close is an event of its own, at the
  pass's transaction time. A fold `--as-of` a time before the pass shows the
  window open, and for the pointers 179 backfilled, no as-of read before the
  migration's day shows one closed. That is right for transaction time: the
  brain had not recorded the close then.

## Deletion and forgetting

**Deletion stays real.** `delete_thought` removes the row; the event is a
tombstone carrying the previous content and metadata in full (008), so the
row is recoverable from the log alone and the delete is survivable. Poisoning
defence (SMD-1724) and privacy both need true forgetting, which an
append-only log fights, so the decision names how it is done rather than
leaving the log to fight it:

- **Forgetting is an amendment, not a deletion of log rows.** 046's
  immutability gate allows one named amendment (the kind-fill, stamping
  `backfilled_at`); SMD-1723's redaction is the second: under its own setting
  it blanks the payload — content, the before/after text, the previous
  content on the tombstone — on **every** row of the log for that
  `thought_id`, and writes a row saying it did. With content in the capture
  row from step 1, a thought's text lives in its capture, in every content
  update's before/after and in its tombstone; the redaction is by thought, not
  by row. **Landed in migration 139 (SMD-1723 PR 1)** as the gate's third
  named amendment, `redact` (055's `payload` took the second slot): under
  `ob1.audit_amend = 'redact'` and the forget's own setting, and only once
  the thought is deleted, each event's `diff` becomes
  `ob1_audit_redacted_diff` — every text the marker `[forgotten]`, every
  metadata object `{"forgotten": true}`, ids, fingerprints and times kept —
  the `source` copied from the metadata blanked, with `redacted_at` stamped
  once. The saying-so row is the ledger,
  `thought_forgotten`, beside the log as the next bullet asks. `forget_thought`
  redacts after the row's delete, not before it, so the tombstone the delete
  writes, which carries the text in full, is redacted with the rest. Since
  migration 144 (SMD-1723 PR 2) it runs as its owner, a SECURITY DEFINER
  wrapper over 139's body: a server role needs `EXECUTE` on `forget_thought` alone,
  and no `UPDATE` on the log, so a forget by hand around it stays the owner's.
- **A redacted thought projects to nothing.** The projector refuses a capture
  event with no content (SQLSTATE `OB003`), so a redaction that blanked the
  text would otherwise stop every fold at that thought. The rule: the
  redaction's saying-so row is a tombstone for the fold — the projector skips
  every event of a redacted `thought_id` and the fold reports the count. A
  redacted thought has no row, as a deleted one has none. The marker the
  fold reads is keyed by `thought_id` and lives beside the log, not in it — a
  small table SMD-1723 owns — because 008's CHECK admits three actions on a
  core append-only table and a fourth would alter it. (Migration 162 has
  since altered it for `mentions`, SMD-3339; the forget's marker stays
  beside the log.)
- **Forgetting exists before the log is the truth.** The log holds text today
  in every content-moving update's before/after and every tombstone (217 of
  440 live thoughts at gate 1's census) with no path to remove it; step 1
  makes that every thought. The decision ordered SMD-1723's redaction no
  later than step 2 and made SMD-2116 blocked by it; step 1's row in the path
  says the text is unremovable until it lands. **Waived at step 2's merge
  (maintainer, 2026-09-26):** step 1 put every thought's text in the log, and
  step 2 adds no text to it — the functions append the same events the
  trigger appended, and the snapshot holds vectors, not text — so the
  text exposure the order guarded was made by 055, already on main, and 060
  widens it by nothing; the one durable store 060 adds is
  `ob1_embedding_snapshot` — a vector for every text ever keyed, edited-away
  and deleted texts included, no FK — which holds no text, and whose rows'
  removal is SMD-1732's arm of the same rule (the next bullet): since
  migration 063 `rebuild_derived(id, reason, input_gone => true, fingerprints)`
  deletes the snapshot rows at a leaving thought's fingerprints — its current
  one, the ones its own lineage rows recorded, and the earlier texts' the
  caller reads from the log — where no standing thought holds them. The order moves one step: the redaction lands no
  later than step 3, SMD-2117's fold, and SMD-2117 is blocked by SMD-1723 as
  SMD-2116 was. (Amended 2026-11-13: the fold is not where a copied log
  first carries text to another server — a tier refresh already copies the
  whole database, the log included (`db/tier.ts`), between the operator's own
  brains. The maintainer kept the block for another reason, at the
  2026-10-25 board review: a captured secret had no removal path at all, and
  step 3 makes the log the input every rebuild folds from. SMD-1793 was
  canceled, its raw deletes gone with their servers, and SMD-1731 and
  SMD-1732 landed; SMD-1723's PR 1 built the redaction, migration 139.)
- **Forgetting reaches the projections through the rebuild.** (As built,
  139: the rebuild runs before the row's delete and the amendment after it,
  so the tombstone the delete writes is redacted with the rest; a thought
  deleted before is forgotten without the rebuild, its snapshot rows taken
  directly.) After the
  amendment and BEFORE the row delete (061's drop trigger leaves nothing to
  walk after it), `rebuild_derived(id, 'forget', input_gone => true,
  fingerprints)` (migration 063, SMD-1732) walks the lineage forward and
  deletes every mechanical descendant the thought keyed — its windows, its
  mentions and edges (the entities left with no evidence pruned), their
  lineage rows, the snapshot rows at its fingerprints — counts the proposals
  and the vector's and tags' rows the cascade takes at the row delete, and
  reports the `derived_from` children as irreproducible: derived prose no
  recipe re-runs, the limit named.
- **Declined: cryptographic shredding** (a key per thought, forgetting by
  discarding the key). A single-operator brain on one Postgres with an
  amendment gate the trigger enforces does not need it, and a key store is a
  second thing to lose. Revisit if the log is ever shipped beyond the
  operator's own database.

## Consistency

**Atomic at the boundary, eventual off the row, convergent by rebuild** —
SMD-1729's rule, made concrete:

- The event and its row commit together, in the writer's transaction, under
  the writer's locks. Read-your-writes holds for every function-borne write;
  a raw write is audited in the same transaction as today.
- The off-row projections lag by seconds or hours behind their leased
  workers (015, 031) and say so where they are read; `rebuild_derived`
  (migration 063, SMD-1732) is what makes the lag safe: any stale projection
  is a call away from its worker's pool, with the reason on the row.
- **The projector is idempotent by the check under a replay, and exactly-once
  is not needed.** Replaying an event already applied recomputes the same AFTER
  image; the check verifies and nothing moves. A fold from a bound resumes
  without re-folding. This is what "The Idempotency Crisis" asks of an
  event-stream consumer, answered by the comparison the trigger already makes
  rather than by a dedupe table; SMD-2117 probes it.
- **Multi-agent conflict is preserved, not resolved, at the write path.** Two
  agents editing one thought serialise on the row lock; both events are in
  the log in `seq` order; the later one wins the row, and an edit carrying
  `if_unchanged_since` against a stamp that moved is refused as a value. What
  the row *should* show when two writes disagree is a consolidation question
  (SMD-1294, SMD-2011), answered by a supersession event that closes a
  window, not by the projector.

## The path

Three steps, each additive, each its own migration and ticket, each landing
on a brain at 053 or later without a window. "Dual-write" — the word the
ticket used — is a misnomer the record retires: from step 2 there is one
truth; the period it names is the one in which the raw in-tree writers still
write the row first and are trigger-audited, not one in which two sources
exist.

| Step | Ticket | What lands | What coexists | Rollback |
| --- | --- | --- | --- | --- |
| 1 | SMD-2115 | the capture event carries `content` and, when set by the writer, `created_at`; the update event carries the key's move; 046's diff rule, its append and 050's stamp become functions the trigger calls; a backfill fills the payload on earlier capture rows — the third named amendment, which needs a third arm in 046's immutability gate (today an UPDATE of `diff` is refused even under the setting, and test-schema asserts so; the arm runs under its own value of `ob1.audit_amend`, removes `diff` from 046's byte-equal comparison as a fifth column under that value alone, fills `diff.content` and `diff.created_at` where absent and nothing else, key by key inside the trigger, and the assertion moves with it; the text comes from the first content-moving update's `before`, else the tombstone's `previous_content`, else the live row, else it is unrecoverable and counted) — or the replay seeds from the row store, decided there after the pass is measured | everything: the trigger still derives the event after the write; no function changes what it returns | none needed for the shape — readers of 046's shape ignore the added keys; the text written into the log is not removable until SMD-1723's redaction exists, which is why that was ordered no later than step 2 (waived at step 2's merge — Deletion and forgetting) |
| 2 | SMD-2116 | the three write functions append then project; the trigger checks under `ob1.projecting` and appends otherwise; the vector snapshot table, seeded once from the rows and fed by live writes from then on, and `ob1_refresh_thought_vector`; the six accepted deltas (the sixth the write path forced: a raw writer's row landing in a fresh capture's window is merged as 046's `ON CONFLICT` merged it); `update_thought`'s COMMENT moves with its body (046's says the predicate is in the UPDATE); blocked by step 1 alone — the decision also ordered SMD-1723's redaction ahead of it, waived at this step's merge (2026-09-26, Deletion and forgetting) | the raw in-tree writers (`review_supersession_proposal`, the backfills, 042's guard) and every community schema's raw write — trigger-audited, so the log stays complete | re-apply 046's bodies (`db/migrate.ts --reapply`, SMD-1193); the log written in between is complete and shaped as before |
| 3 | SMD-2117 | `db/fold.ts` — the fold in the log's order (`ob1_thought_events_in_order`: `seq` since the boundary, `(created_at, seq)` before it), bounded, into a tier or a named schema, with a verify mode; its input the log and the snapshot, both copied for a fold onto another server; it rebuilds the thought rows and nothing else — the chunks, claims, citations, facets, graph and the pages with their sections (064 — cascade-deleted with their thought row by a replayed tombstone, rebuilt only by the store's writers) are the workers' and the rebuild primitive's, and the report names them as not rebuilt (gate 2's replay landed in a database with no chunks, claims or citations) — 068's node_state projection and 071's gate are kept by triggers on the rows, so a fold into `thoughts` drives them like any writer, and one with the triggers disabled is followed by `ob1_rebuild_node_projection()` and `ob1_rebuild_source_gate()`; defined over the events written since step 1 until step 1's backfill has run on the brain (a fold that meets a capture with no content stops and names it), and faithful from step 1 on (earlier update events carry no key move, so their key is derived under 018's rule and counted); the verify mode folds a sample beside its rows and tolerates two kinds of difference and no other — a raw insert's NULL key filled, a pre-step update's derived key, each under its own count; a function-borne capture must carry a backdating writer's `created_at` once the ingester moves onto the functions (today only the trigger's raw path fills it; the form is this step's to decide); the raw in-tree writers append their own event first; `thought_changes` reads a capture's head from the event; blocked by SMD-1723's redaction, whose order moved here from step 2 at that step's merge (2026-09-26) — a fold copies the log, and text the log holds with no removal path must have one before it travels | a community schema's raw write, still trigger-audited: the contract is unchanged | none needed — a tool and moved callers |

What does not change on any step, and is the contract this record holds:

- **For a vendored or community writer: the surface.** `thoughts` is a
  table; `upsert_thought`, `update_thought` and `delete_thought` keep their
  signatures and their returns; a raw `INSERT`, `UPDATE` or `DELETE` on the
  row is audited as it is today; `ADD COLUMN`, `CREATE INDEX`, `REFERENCES`
  and a row trigger keep applying because a table is what they are run
  against. One bound C6 did not measure (it applied the DDL, it did not
  write under a projection): a community row trigger that writes a sidecar
  table is untouched, but one that writes a `thoughts` row during a
  function-borne write now meets the check: a foreign row must be a bump
  (an empty diff by 046's diff rule — a community column the rule does not
  read is free), or, under a tombstone's projection alone, a successor's
  pointer nulled and nothing else; a write to the event's own row must leave
  it the event's AFTER image; anything else refuses — where today the write
  is merely audited. No schema in the tree does this (the one row
  trigger writes its own table); the contract says so rather than promising
  wider. The contributor delta SMD-1999 measured — signatures, returns,
  DDL, the raw write audited — is empty and the decision keeps it so. What
  does move, for every caller, is the stamp: an identical re-capture, a no-op
  edit and a vector refresh no longer bump `updated_at` (the accepted deltas
  above), so a caller reading the stamp as "something happened" reads less
  than today, and more truly.
- **For the guard rail:** unchanged. The one sentence added to `CLAUDE.md`
  points here.
- **For the pins:** preflight's recognisers and test-schema's sentinel reads
  name the current bodies and move with them at each step, as they did at
  032, 033, 035 and 046 — and so does each function's `COMMENT`, which
  states its refusal paths (046's on `update_thought` says the predicate
  sits in the UPDATE; step 2 retires that path and rewrites the sentence).

After step 3 the projector is the row's only in-tree writer, the row store is
disposable, and a tier refresh (SMD-1806) can be a fold. Then the reads the
program wants become folds too: `node_state` (SMD-2074) first, the belief
state (SMD-1735) after it, and a fork of the brain at a point in time is the
bounded fold into a tier that writes on (SMD-2118, Low, blocked by step 3).

## Declined

- **A view named `thoughts` with `INSTEAD OF` triggers** (option 1) and **a
  projection table beside a compat view** (option 3): the DDL surface the
  community schemas use refuses a view, measured on every clause; three
  schema files run `ADD COLUMN`, two run `CREATE INDEX`, six `REFERENCES`
  stand in four, one row trigger. Recorded so the view is not re-proposed on
  the ground that row locks work through it — they do, and it was never the
  obstacle.
- **Pure event sourcing** — no snapshots, every projection rebuilt from the
  log from zero. Gate 1 measured the graph's rebuild at hours; a snapshot
  keyed by provenance makes every rebuild O(changed rows).
- **An external event bus or an asynchronous projector.** Postgres-only
  (SMD-1795); read-your-writes (decision 4). The event store is one table,
  the projector one function, the snapshot one table, all in-repo.
- **A second log for comprehension events.** The off-row derivations are
  projections with lineage rows (SMD-1731), not events of the thought; one
  aggregate, one log.
- **Dual-write in application code** — every server and worker appending
  its own event. Seven servers, the workers and the vendored surface all
  reach the row through three SQL functions; the functions are the one door,
  and the door is where the event is written.
- **A verb column on the event.** 046's rule: derived from the key and the
  call, never declared by the payload. The verb is a read over what the row
  already carries.
- **Making the ADR itself a checked artifact.** Its claims are the two
  README sections' measured results and the migrations' bodies, each held
  by its own suite and CI step; a second copy of those numbers here would be
  one more thing to hold stale.

## Not decided here

- **The log's partitioning.** 046 chose `RANGE` on `created_at` by month and
  did not apply it; SMD-1697's bench decides when. (SMD-1947 benches 055's
  census and backfill at a million rows — a question of its own.)
- **The redaction amendment's exact shape** (which keys of `diff` blank, what
  the saying-so row carries) — decided by SMD-1723 in migration 139 (above);
  what the projector does with a redacted thought is decided above, and is
  SMD-2117's to build.
- **The graph's fingerprint and every recipe** — decided and landed after this
  record by SMD-1731 (migration 061): `derivations`, the table the projections
  table above depends on; the rebuild that walks it landed as migration 063
  (SMD-1732). What stays open is the tags: written before 061 no row can
  attribute them, and after it no worker re-tags a thought, so a stale tags
  row is marked by the rebuild and waits for a pool that does not exist yet.
- **Where a pre-step capture's text comes from on a replay** — the backfill
  or the row store; SMD-2115 measures the backfill on the dogfood log before
  choosing, and leans to the backfill. Until it lands the fold is defined
  over the events written since step 1 (the path, step 3).
- **The door vocabulary, and a helper that reads the verb.** `origin` holds
  whatever string each writer passes as `via` — a file path
  (`db/reembed.ts`, `db/sync-linear.ts`), a bare word (`consolidate`,
  `ingest-records`), a server's name, and one SQL function's own name set as
  its `via` (`backfill_thought_actors`, 050); reading the
  comprehended sub-type off it wants a registry or a convention the writers
  hold, the labelling pass has to pass one at all, and the ingesting writers
  have to declare `trust` or be classified, or their rows read as Expressed.
  Filed with `ob1_event_verb(row)` when a reader needs the verb, not before.
- **A row with no capture event.** A bulk load from before 008, or a raw
  insert the trigger never saw, has a row and no log; gate 2's corpus had an
  event for every row. The fold cannot rebuild such a row and reports the
  count; whether SMD-2115's backfill synthesises a capture from the row is
  decided there.
- **Benchmarking against Zep's DMR or a temporal-memory suite** — stays under
  the eval program (SMD-1039).

## Held by

Nothing in this page is enforced by this page. What holds the decision:

- gate 1's runner in CI — "Projection-replay rules" in the portable-server
  job (the pure rules, self-checked) and "Projection-replay fixture" in the
  data-layer job (the rules on a seeded Postgres; drift fails). Gate 2's
  runner was retired when SMD-2116 shipped the bodies it prototyped as
  migration 060: its contract criteria are `db/test-schema.ts` [56], its
  behaviours `db/test-live.ts`, its cost line 060's header;
- test-schema's sentinel reads and preflight's recognisers, which pin the
  write functions' bodies and move with them at every step;
- the SQL-safety rule (`scripts/check-consistency.ts` check 21): no
  `.sql` in the tree destroys a row a brain holds, the log's own
  `BEFORE TRUNCATE` refusal included;
- the version rules: each step is a fragment with its migration, MINOR, cut
  at the next release.

## Prior art

The pattern is converging, not novel; Daemonic Brain's contribution is this
pattern on one Postgres, vector-first, dogfooded against its own board.
**Zep / Graphiti** (arxiv 2501.13956) is the reference for the temporal
model: four timestamps in two pairs, a contradiction closing a window rather
than deleting, edges with validity intervals and episode provenance — the
shape SMD-2011 and SMD-1738's phase 2 take. **"The Log is the Agent"** (arxiv
2605.21997), **PROJECTMEM** (2606.12329) and **ESAA-Conversational**
(2606.23752) share the thesis — the append-only log as truth, the working
state a deterministic projection — and claim the replay, fork and lineage
payoffs this record schedules. **Tacnode, "CQRS for AI Agents"** is the
counterpoint that made decision 4 hard: an agent is its own read-side
consumer, so the projector is synchronous. **StateFuse** (2607.05844) on
conflict-preserving multi-agent writes is answered here by the log keeping
every write and consolidation deciding the row.

## Related

- `evals/README.md` § "Can the read model be rebuilt without re-embedding
  the world?" (SMD-1998) and § "Does the extension contract survive the
  move?" (SMD-1999) — the two gates, their reports verbatim
- `db/migrations/060_append_then_project.sql` — step 2, the prototype's
  bodies shipped (the prototype SQL under `evals/writable-projection/` was
  retired with it)
- `db/migrations/046_thought_audit_event_shape.sql`,
  `050_thought_actor_on_the_row.sql`, `052_thought_changes.sql` — the log as
  it stands
- `db/README.md` — "Migration 046 makes `thought_audit` the log of record"
- `docs/safe-agent-memory-provenance.md` — the provenance vocabulary the
  event's `stance` and `trust` carry
- SMD-1729 — the claim-log program this record is the explicit form of;
  SMD-2115, SMD-2116, SMD-2117 — the path; SMD-2118 — the point-in-time fork;
  SMD-2011, SMD-1725 — valid time; SMD-1723 — forgetting; SMD-1731, SMD-1732 —
  lineage and the rebuild primitive; SMD-2074 — the first fold
