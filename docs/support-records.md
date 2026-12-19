# Support records: what a derived thought rests on, and which sources suffice (SMD-3896)

A design record. **The maintainer decided its four choices on 2026-12-17**, before it was built (rows 1 to 4), a fifth the same day, which a review of the first pull request raised (row 11), a sixth on 2026-12-18, which its third review raised (row 9), four more on 2026-12-18 for the second pull request (rows 12 to 15), and two on 2026-12-19 for the third (rows 16 and 17). Rows 5 to 8 and 10 are the shapes the first pull request chose inside them. Migration 173 builds rows 1, 2 and 5 to 11 in SQL; the second pull request builds rows 3 and 12 to 15, the write argument and the reads; the third builds rows 16 and 17, the writers; row 4 is the split into pull requests. "Order" maps each piece to its pull request.

## Terms

- **Thought, version:** as [claim-validity.md](claim-validity.md) uses them. A version is a thought's id with its `content_fingerprint`.
- **Source:** a thought another thought rests on. Every source is a local thought id: a source from another brain (SMD-3272) is not built.
- **Support record:** one thought's whole account of its sources: an entry per source, the record's coverage, the thought's version it was written against, who wrote it and, where a model wrote it, the recipe.
- **Entry:** one source at the version the writer read (`source_fingerprint`), its relation, and its set.
- **Relation:** how a source bears on the thought: `supports`, `assumes`, `summarises`, `contradicts` or `derived_from`.
- **Set:** a group of entries that are all needed. Any one whole set suffices. A `contradicts` entry is in no set.
- **Coverage:** `complete` (these are all its sources) or `unknown` (there may be others).

## Why

What a thought rests on is recorded three ways on main, and none says how a source supports it:

- **`derived_from`** (025): a flat list of ids. No relation, no version, and every source reads as required.
- **Citation facets** (042): one statement and one source. Nothing writes them.
- **Lineage rows** (061): for mechanical artifacts. Exact versions, but every input is required.

So a summary built from two independent reports cannot say that either one suffices, and losing one source reads as losing the conclusion. Coverage is never stated: a thought with no `derived_from` may be first-hand, or may have sources nobody recorded.

Measured on stable, read-only, 2026-12-17: 412 of 5,660 thoughts carry `derived_from`, naming 1,349 source ids, at most 42 on one thought. None names a deleted thought or itself. No citation facet exists.

## The decision

| # | Decided | Status |
|---|---|---|
| 1 | **The record is a facet kind, `support`, on `thought_facets`.** One active row per thought holds the whole record. A new record replaces the old: the old row is closed and points at the new one, and stays as history. A record is never edited in place. | decided by the maintainer (2026-12-17) |
| 2 | **Cycles are allowed, and every reader is guarded.** A may rest on B and B on A. Every read is one level deep, so it cannot loop. A self-reference is refused by name. | decided by the maintainer (2026-12-17) |
| 3 | **The writers' argument is added by this ticket.** SMD-1733 is not built, so the record and its write argument on capture and `update_thought` come here (PR 2), in one shape. | decided by the maintainer (2026-12-17) |
| 4 | **Three pull requests**: the SQL (PR 1), the write argument and the reads over MCP and REST (PR 2), the writers (PR 3). No new table: the record is a facet, and no column of `thoughts` changes. | decided by the maintainer (2026-12-17) |
| 5 | **A contradicting source is in no set.** It never makes a set stand or fall. | chosen in PR 1 |
| 6 | **A source states as standing, moved, superseded_here, superseded, forgotten or gone.** Moved (its text has changed since the writer read it) still counts. So does superseded_here: the source is on the thought's own supersedes chain (the thought it supersedes, that one's, and so on), as in a merge, so the source's content lives on in the thought (added by review pass 3, widened from one step to the chain by review pass 4; stable, read-only, 2026-12-18, holds no thought resting on a source two or more steps back on its own chain). The chain is walked at most 100 steps; a source further back reads superseded. Superseded by another thought, forgotten and gone fall. A set stands while each of its entries stands, moved or is superseded_here. | chosen in PR 1 |
| 7 | **A support record reads supported, unsupported or none.** Supported: a set stands. Unsupported: sets exist and none stands. None: a record with no set. A complete record whose every set fell reads unsupported, never first-hand. A thought known only through `derived_from` reads unknown (row 9), and one with neither reads none. | chosen in PR 1 |
| 8 | **Reads are one level deep.** `support_of` reads each source's own row, the supersession projection (068) and the forgotten ledger (139), never the source's own record. | chosen in PR 1 |
| 9 | **A thought known only through `derived_from` is listed, not judged.** A compatibility view, `thought_support_entries`, lists a thought with no record through its `derived_from`: one `derived_from` entry per source, in no set, coverage unknown. `support_of` gives each entry's source state and reads the thought unknown. Only a support record is judged. `derived_from` keeps its meaning, and no stored row changes. Measured on stable, read-only, 2026-12-18: read as one set with every source required, 81 of the 412 thoughts that carry `derived_from` would read unsupported at once, through 164 fallen source entries. 20 of them are Linear issue rows, from 2 sources; the other 144 are notes that got a newer version (about 55 release-plan notes, 54 session summaries, 11 "SMD-n —" notes and 24 others), from 55 sources. 87 of the 164 name a source whose successor the same `derived_from` also lists: the writer consulted both versions. 70 of the 81 still have standing sources, 34 are superseded themselves, and 80 are session notes whose `derived_from` means "consulted". Chosen over: one set, every source required (81 of 412 unsupported on day one); each source its own set (claims more than `derived_from` said). | decided by the maintainer (2026-12-18) |
| 10 | **The writer is stamped from the key**, never taken from the payload. The writer refuses as values: a missing source, a source whose fingerprint has moved since the writer read it, a thought whose fingerprint has moved, a self-reference, a malformed record. | chosen in PR 1 |
| 11 | **A source already superseded when the record is written is accepted, and the reply says so.** The record says what its writer used: refusing it would block recording what was actually used. The reply gives the record's state as `support_of` reads it at once, and each source that has fallen, with its successor. A record sent again, unchanged, gets the same reply. | decided by the maintainer (2026-12-17) |
| 12 | **The support write runs after the thought's write, in a short transaction of its own.** A capture stays one statement. `record_support` in the same transaction would take its locks (the supersession advisory lock, then the rows) in the reverse of `update_thought`'s order, a deadlock risk, unless every such write first took the global lock. The store sets `ob1.actor` to the key's envelope with its scope, then calls `record_support`. A refused record leaves the thought standing, and the reply carries the refusal beside it. | decided by the maintainer (2026-12-18) |
| 13 | **A capture-only key's `support` is refused by scope** (`REFUSED_SUPPORT_SCOPE`), as `client_key` is, before any model call and with nothing written: `record_support`'s refusals (`SOURCE_NOT_FOUND`, `SOURCE_MOVED`…) would tell such a key whether a thought exists. Its `derived_from` stays open, trimmed as before. | decided by the maintainer (2026-12-18) |
| 14 | **The write argument is named `support`**, on `capture_thought` and `update_thought`: `{entries: [{source_id, source_fingerprint?, relation, set?}], coverage, fingerprint?, recipe?}`, the record `record_support` takes. SMD-1733 later adds stance beside it. | decided by the maintainer (2026-12-18) |
| 15 | **No withdrawal yet.** `record_support` needs 1 to 200 entries, so it cannot withdraw a record; `support: null` is refused. A way to clear one needs a SQL function of its own: SMD-5523. | decided by the maintainer (2026-12-18) |
| 16 | **The third pull request covers the thought writers that run**: `db/bio-profile.ts` (a model-written summary of a person), board-sync's and the importer's dated ticket sections, `capture_deliverable`, and the session-summary skill's instructions. The ticket also named consolidation proposals and page sections: consolidation writes no thoughts (its proposals, relations and settled parts are rows of their own), and page sections are not thoughts, with no page generator on main. | decided by the maintainer (2026-12-19) |
| 17 | **The session-capture hook stays on `derived_from`.** It holds a capture-only key, which row 13 refuses `support`, and its `derived_from` means "consulted" (the ids it saw in the transcript, at most 60), which row 9 reads unknown. | decided by the maintainer (2026-12-19) |

## The shape (migration 173)

- **The facet.** `payload {entries: [{source_id, source_fingerprint, relation, set}], coverage, fingerprint, writer, recipe?}`, 1 to 200 entries, a source at most once in a set. `thought_facets_validate` checks it. One row stands per thought (`thought_facets_support_active_uniq`).
- **`record_support(thought, record)`** writes it. An omitted fingerprint is stamped from the thought or source now. The same record again writes nothing. Every success, the unchanged one too, carries `state` (`supported`, `unsupported` or `none`, as `support_of` reads the record at once), `fallen` (each source in a set that has fallen, once: `source_id`, `source_state` and, for a superseded source, `superseded_by`, its successor; a contradicting source is in no set, so it is never listed) and `thought_moved`. So a writer that names a superseded source is told at once. The thought is locked against a delete, not an edit, so an edit that commits while the write runs leaves the record naming the version read first: `thought_moved` says so. The reply's `entries` and `sets` count the record as stored, where a set sent as 1.0 is set 1. An empty fingerprint is read as omitted.
- **A second writer.** `CONCURRENT_RECORD` means a standing record appeared beside the write's. At READ COMMITTED only a raw INSERT, which skips the advisory lock, can make one. Under REPEATABLE READ the snapshot predates the lock wait: the second of two `record_support` calls on a thought's first record answers `CONCURRENT_RECORD`, and on a replacement fails with a serialization failure (40001). Under SERIALIZABLE both fail with 40001. Preflight fails a server whose default is REPEATABLE READ and warns at SERIALIZABLE.
- **The writer field** is stamped from the key by `record_support`, the one writer. The validator checks only that it is an object, so a row written by a raw INSERT carries whatever its writer said, as a relation facet's `judge_key` does. The writer is as trustworthy as INSERT on `thought_facets`. It is not stamped in the validator: a restore would overwrite every writer with the restorer's.
- **`support_of(thought)`** is the standing read: origin, state, coverage, whether the thought moved, each entry's state and each set's. A thought known only through `derived_from` reads `unknown`, its entries listed with their states and no sets.
- **`thought_support_entries`** is the compatibility view. A `derived_from` row has `set_no` null, and so does `support_dependents`' row for it. A `derived_from` element naming the thought itself is left out of it, of `support_of` and of `support_dependents`: `update_thought` (032) admits one, and read as support it would stand the thought on itself. An element that is not a thought id is left out too. A raw write can store one, because 025's CHECK holds the array and not its elements. Each cast is guarded, so no plan makes a read throw on such an element. A `derived_from` with no element left reads origin `none`.
- **`support_dependents(source, limit)`** is the reverse lookup: what rests on a thought, through a GIN index on the entries and 025's index on `derived_from`. `find_derivatives` (025) and `derivation_descendants` (063) are unchanged. It finds a `derived_from` id as stored. Every public writer stores it lower-case. An upper-case id that a raw write stored is read by the view and `support_of`, but `support_dependents` does not find it.

## The server (SMD-3896 PR 2)

- **`capture_thought`'s and `update_thought`'s `support`** (rows 12 to 15). The schema holds 173's shape, so a malformed record is refused before the thought is written. The record is written on the thought a capture lands on, new or holding the text already, but not where a `client_key` matches a thought holding other text, which writes nothing. On an edit it follows the edit, and a `fingerprint` given must be the new text's. Alone it updates the record and not the thought: `if_unchanged_since` is read against the thought, and a thought `record_support` does not find is `NOT_FOUND`, as an edit's. A record without a `fingerprint` names the version the call wrote or read, so an edit between the two writes is refused `THOUGHT_MOVED`. A source is named by its id or the `client_key` it keeps, as `derived_from` is. A record written cites its sources in the query log (`<writer>/support`).
- **A support write with no answer the server reads** (the store down, a brain before 173, a role without the `support` group, an answer the server does not read) beside a capture or an edit is the value `UNAVAILABLE`: the thought stands (row 12, review pass 1). Its `reason` says what next (review pass 2). `store_fault` is retryable: the record was not written, and can be sent again with `update_thought`'s `support` alone. The other three wait on an operator, `retryable` false: `no_record_support` (migration 173 is not applied), `no_support_grant` (the server's role lacks the `support` group) and `answer_unread` (the server does not read the brain's answer, a version mismatch; the record may stand, and `thought_support` reads it once the two are of one version). Sent alone, it fails the call, as nothing else was written.
- **A source named twice in a set once the names are read** (one thought by its id and by its `client_key`) is refused `REFUSED_INPUT` before anything is written, as the schema refuses one named twice by its id (review pass 2).
- **`thought_support`** (`GET /v1/thoughts/{id}/support`) is `support_of`, and **`thought_dependents`** (`GET /v1/thoughts/{id}/dependents`) is `support_dependents`, asked for one row past its limit so `truncated` says whether more stand. Its limit is 1 to 1999, one under 173's clamp of 2000, so that row is always one the brain gives. Both are read scope. Neither refuses an id that is no thought: `thought_support` answers found false, `thought_dependents` no rows.
- **Preflight's `support` row** checks the three functions, the view and the server role's `support` group.

## The writers (SMD-3896 PR 3)

Rows 16 and 17. Each writer sends its record after the thought's own write, in a short write of its own (row 12): never inside a transaction that already holds a thought's row.

| Writer | Relation | Sets | Coverage | Recipe | Where |
|---|---|---|---|---|---|
| `db/bio-profile.ts`, a person's profile | `summarises` each source the model was given this run; `assumes` a source the previous profile carries that this run did not send | one set, every entry: the profile rests on all of them, so a source superseded or gone makes it read unsupported, the sign to run it again | `complete` when the entries are exactly this run's sources and all fit; else `unknown`, the first 200 kept, this run's first | `{model, prompt_version}`, `BIO_PROFILE_PROMPT_VERSION` bumped by hand when what the model is asked changes | the store's `recordSupport` as the worker key, once the profile's write has committed; a refusal or a fault is said and the profile stands |
| A ticket's dated section (SMD-2059), by board-sync | `derived_from` the ticket's row | set 1 | `complete` | none | the store's `recordSupport` as board-sync, once the section's row stands (captured, edited, patched or as it was); on a brain before 173 none, said once |
| The same section, by the importer (`db/ingest-records.ts`) | as board-sync's | set 1 | `complete` | none | after the record's own transaction has committed, as the run's actor (`recordSupportOn`, the store's transaction): inside it, the advisory lock would come after the row's |
| `capture_deliverable` | `derived_from` the spec | set 1 | `unknown`: the spec is what the output was built against, not all it rests on | none | `capture_thought`'s own path (`writeSupport`: `UNAVAILABLE`, the cites), once the deliverable is recorded or found recorded; the reply's `support` |
| The session-summary skill (`skills/session-summary`) | `summarises`, or `supports` or `assumes` where truer, each thought the agent read or built on | as the agent judges: one set when all are needed, a set of its own for a source that suffices alone | `unknown` unless it knows these are all its sources | none | `capture_thought`'s `support`, when its key can read; `derived_from` as before |

The same record again writes nothing, so a dated section visited unchanged answers `unchanged`; a ticket whose text moved writes its sections' records again, naming the row's new version. `capture_deliverable` is open to write keys alone, so a key that cannot read never meets a record's refusal (row 13).

## Not here

- **Withdrawing a record:** SMD-5523 (row 15).
- **Consolidation** writes no thoughts: its proposals, relations and settled parts are rows of their own (row 16).
- **Page sections** are not thoughts, and no page generator exists on main (row 16).
- **The session-capture hook** (`recipes/session-capture-hook`) stays on `derived_from`: a capture-only key, its ids "consulted" (row 17).
- **Validity's supported state** read from these records ([claim-validity.md](claim-validity.md) reads citations today): SMD-5471.
- **Forget and support records**: SMD-5472. A forgotten source falls in a support record: its entry stays, an id and not the text, and reads `forgotten`. But it vanishes from a `derived_from` reading, because `forget_thought` (139) strips its id from other thoughts' `derived_from`: `[A, B]` with A forgotten lists B alone, and `[X]` with X forgotten reads origin none. Forget's `irreproducible[]` lists those `derived_from` thoughts, but not the thoughts whose support records name the source.
- **Foreign sources** (SMD-3272 is not built). Every source is a local thought id.
- **Trust** through these records: SMD-1734.
- **The impact walk** over the reverse lookup: SMD-3897.

## Order

| Piece | Builds | Depends on |
|---|---|---|
| SMD-3896 PR 1 | Rows 1, 2 and 5 to 11 in SQL (migration 173), the `support` grant group and this record | — |
| SMD-3896 PR 2 | The write argument on capture and `update_thought`, the reads over MCP and REST, and preflight's row for the group (built: "The server") | PR 1 |
| SMD-3896 PR 3 | The thought writers that run: bio-profile, the dated sections' two writers, `capture_deliverable` and the session-summary skill (built: "The writers") | PR 2 |

## Related

- SMD-1729 (the claim-log parent); SMD-3887 and [claim-validity.md](claim-validity.md) (versions and states).
- SMD-2315 (`derived_from` cycles), SMD-2293 (the multi-input census), SMD-1733 (citations' write path), SMD-3897 (the impact walk), SMD-1734 (trust).
