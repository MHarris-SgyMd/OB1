# Support records: what a derived thought rests on, and which sources suffice (SMD-3896)

A design record. **The maintainer decided its four choices on 2026-12-17**, before it was built (rows 1 to 4), and a fifth the same day, which a review of the first pull request raised (row 11). Rows 5 to 10 are the shapes the first pull request chose inside them. Migration 173 builds rows 1 to 11 in SQL. "Order" maps the rest to the pull requests that build it.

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
| 6 | **A source states as standing, moved, superseded, forgotten or gone.** Moved (its text has changed since the writer read it) still counts. Superseded, forgotten and gone fall. A set stands while each of its entries stands or moved. | chosen in PR 1 |
| 7 | **The thought reads supported, unsupported or none.** Supported: a set stands. Unsupported: sets exist and none stands. None: no record, or a record with no set. A complete record whose every set fell reads unsupported, never first-hand. | chosen in PR 1 |
| 8 | **Reads are one level deep.** `support_of` reads each source's own row, the supersession projection (068) and the forgotten ledger (139), never the source's own record. | chosen in PR 1 |
| 9 | **`derived_from` keeps its meaning.** A compatibility view, `thought_support_entries`, reads a thought with no record through its `derived_from` as one set of `derived_from` entries with coverage unknown. No stored row changes. | chosen in PR 1 |
| 10 | **The writer is stamped from the key**, never taken from the payload. The writer refuses as values: a missing source, a source whose fingerprint has moved since the writer read it, a thought whose fingerprint has moved, a self-reference, a malformed record. | chosen in PR 1 |
| 11 | **A source already superseded when the record is written is accepted, and the reply says so.** The record says what its writer used: refusing it would block recording what was actually used. The reply gives the record's state as `support_of` reads it at once, and each source that has fallen, with its successor. A record sent again, unchanged, gets the same reply. | decided by the maintainer (2026-12-17) |

## The shape (migration 173)

- **The facet.** `payload {entries: [{source_id, source_fingerprint, relation, set}], coverage, fingerprint, writer, recipe?}`, 1 to 200 entries, a source at most once in a set. `thought_facets_validate` checks it. One row stands per thought (`thought_facets_support_active_uniq`).
- **`record_support(thought, record)`** writes it. An omitted fingerprint is stamped from the thought or source now. The same record again writes nothing. Every success, the unchanged one too, carries `state` (`supported`, `unsupported` or `none`, as `support_of` reads the record at once) and `fallen` (each source that has fallen, once: `source_id`, `source_state` and, for a superseded source, `superseded_by`, its successor). So a writer that names a superseded source is told at once.
- **A second writer.** `CONCURRENT_RECORD` means a standing record appeared beside the write's. At READ COMMITTED only a raw INSERT, which skips the advisory lock, can make one. Under REPEATABLE READ the snapshot predates the lock wait: the second of two `record_support` calls on a thought's first record answers `CONCURRENT_RECORD`, and on a replacement fails with a serialization failure (40001). Under SERIALIZABLE both fail with 40001. Preflight fails a server whose default is REPEATABLE READ and warns at SERIALIZABLE.
- **The writer field** is stamped from the key by `record_support`, the one writer. The validator checks only that it is an object, so a row written by a raw INSERT carries whatever its writer said, as a relation facet's `judge_key` does. The writer is as trustworthy as INSERT on `thought_facets`. It is not stamped in the validator: a restore would overwrite every writer with the restorer's.
- **`support_of(thought)`** is the standing read: origin, state, coverage, whether the thought moved, each entry's state and each set's.
- **`thought_support_entries`** is the compatibility view. A `derived_from` element naming the thought itself is left out of it, of `support_of` and of `support_dependents`: `update_thought` (032) admits one, and read as support it would stand the thought on itself. An element that is not a thought id is left out too. A raw write can store one, because 025's CHECK holds the array and not its elements. Each cast is guarded, so no plan makes a read throw on such an element. A `derived_from` with no element left reads origin `none`.
- **`support_dependents(source, limit)`** is the reverse lookup: what rests on a thought, through a GIN index on the entries and 025's index on `derived_from`. `find_derivatives` (025) and `derivation_descendants` (063) are unchanged.

## Not here

- **The write argument** on capture and `update_thought`, over MCP and REST: PR 2.
- **The writers**: summaries, consolidation proposals and generated page sections: PR 3.
- **Validity's supported state** read from these records ([claim-validity.md](claim-validity.md) reads citations today): SMD-5471.
- **Forget and support records**: SMD-5472. A forgotten source falls in a support record: its entry stays, an id and not the text, and reads `forgotten`. But it vanishes from a `derived_from` reading, because `forget_thought` (139) strips its id from other thoughts' `derived_from`: `[A, B]` with A forgotten reads supported on B alone, and `[X]` with X forgotten reads origin none. Forget's `irreproducible[]` lists those `derived_from` thoughts, but not the thoughts whose support records name the source.
- **Foreign sources** (SMD-3272 is not built). Every source is a local thought id.
- **Trust** through these records: SMD-1734.
- **The impact walk** over the reverse lookup: SMD-3897.

## Order

| Piece | Builds | Depends on |
|---|---|---|
| SMD-3896 PR 1 | Rows 1 to 11 in SQL (migration 173), the `support` grant group and this record | — |
| SMD-3896 PR 2 | The write argument on capture and `update_thought`, the reads over MCP and REST, and preflight's row for the group | PR 1 |
| SMD-3896 PR 3 | The writers: summaries, consolidation proposals, page sections | PR 2 |

## Related

- SMD-1729 (the claim-log parent); SMD-3887 and [claim-validity.md](claim-validity.md) (versions and states).
- SMD-2315 (`derived_from` cycles), SMD-2293 (the multi-input census), SMD-1733 (citations' write path), SMD-3897 (the impact walk), SMD-1734 (trust).
