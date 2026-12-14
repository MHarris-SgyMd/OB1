---
type: added
bump: minor
tickets: [SMD-2993]
migrations: []
---

## Changelog

The entity read takes its id in the path, `GET /v1/entities/{id}`, and nothing else names an entity to it (SMD-2993 PR 1b, settled before release; the entry for SMD-2993's entity reads describes the read). The REST client is regenerated.

## Record

The entity read moves to GET /v1/entities/{id}, by id alone: PR 1b (SMD-2993)

PR 1b of SMD-2993, between PR 1 (OB1 PR 1068, the two reads) and PR 2 (the entity listing). PR 1's record has the reads as they merged; this changes one of them before a release carries it.

**What changed.**
- **The route.** `entity` is `GET /v1/entities/{id}`, the id in the path. PR 1's `GET /v1/entity` goes, so the single read and PR 2's listing share `/v1/entities`.
- **By id alone.** The read's `name` and `type` inputs go, with the `REFUSED_ENTITY_INPUT` refusal (neither or both of id and name, a type with an id) and `ENTITY_AMBIGUOUS` (a name under two types). An id that is no uuid, or no entity's, is `ENTITY_NOT_FOUND` (404), its `id` always given to the words and among the facts only where it is a uuid.
- **The name resolution stays in the store** (`findEntities` by name: 016's rule, a merged name before an entity's own, one entity per type), for PR 2's listing to serve. [36] now reads it through the store directly.
- **Words.** The `entity` description and the server README say the read is by id, and where an id comes from. The not-found words name both sources of an entity's id. The description adds how to reach an entity by its name until the listing: search for a thought that names it, and read that thought's entities.
- **An empty id is no input** (`min(1)`): over MCP it is refused by the tool's schema, where it had reached the REST client and faulted.
- **PR 1's changelog line**, unreleased, now describes the read as it will ship, by id at `/v1/entities/{id}`, at the maintainer's word of 2026-12-14: both lines go into one release's notes, which would otherwise contradict each other. PR 1's record is untouched. This PR's own line states the shipped fact alone, under Added beside PR 1's: it names no later PR, which the same release may carry, and no removal of what no release had (review pass 2).

**Why.** The maintainer's decision of 2026-12-14: the single read at `/v1/entities/{id}`, and a name looked up through PR 2's listing. One route each, and a name under two types listed rather than refused. PR 1 merged after the v2.3.0 cut, so no release carries `/v1/entity` and no caller loses it. SMD-2993's Verify line "a name that exists under two types asks for the type rather than guessing" is the listing's to meet now.

**Held.**
- test-rest-sql [36]: every read of an entity through the path; through both doors by id, one reply. The old route answers 404 `NO_ROUTE`, and a name in the query is refused 400 `REFUSED_INPUT`. Over MCP a name without an id, or an empty id, is an input error, not a call. No entity by that id is 404, naming it. The store's name resolution: a loosely written name and a merged one find their entity, a name under two types finds each in type order, one type asked finds its own, a name of punctuation or no entity's finds none.
- test-server [23g]: the refusal words and the core by id. A blank id and an id that is no uuid are refused before the store is asked, as is a cursor of another shape. The id is passed lower-case, and an id no entity has is `ENTITY_NOT_FOUND` naming it.
- test-client's sample for `entity` by id; the REST client regenerated.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | PR 1's unreleased changelog line advertised GET /v1/entity, a name lookup and ENTITY_AMBIGUOUS, beside this PR's line removing them in one release's notes | cold-read | at the maintainer's word, PR 1's changelog line describes the read as it ships; its record untouched (e82d900c0) |
| 1 | An empty id over MCP reached the REST client and faulted FAILED | run-it | min(1): an input error, held in [36] (e82d900c0) |
| 1 | [36]'s old-route row passed on any 404, and its MCP row on any error | cold-read | NO_ROUTE asserted, and the input error by its words (e82d900c0) |
| 1 | The description left a model no way from a name to an id; stale words in [23g]'s header, [36] and the store's name resolution | cold-read | said: search for a thought that names it and read its entities; the words corrected (e82d900c0) |
| 2 | This PR's changelog line promised PR 2's listing to come, false in the release that likely carries PR 2, and announced removals no release had | cold-read | the shipped fact alone, under Added beside PR 1's; PR 1's line no longer counts its pull requests (a978b91f5) |
| 2 | The way from a name to an id named no tool, and the not-found words gave none | cold-read | search_thoughts_keyword named in the description, the not-found words and the README (a978b91f5) |
| 2 | An id a URL path cannot carry (`.`, `..`) faults over MCP in every read with its id in the path | run-it | Not taken: SMD-5316, the class across tools (a978b91f5) |

**Not taken.**
- **The name resolution stays in the store** with no operation over it until PR 2, which is next on the ticket's plan.
- **changes/README.md's rule** (a later PR leaves a merged fragment's changelog line as it is) gains no written exception: the maintainer's word for this one is in this record. Whether an unreleased line may be corrected as a rule is the maintainer's to decide.
- **An id a URL path cannot carry** (`.`, `..`; an empty one for the reads still without `min(1)`) faults over MCP before the call in every read with its id in the path, `fetch` and `thought_entities` among them: SMD-5316.
