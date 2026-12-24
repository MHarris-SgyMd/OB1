# 867. test-live drops [7] and [13]'s 4-argument row, which repeat what test-schema runs on PostgreSQL 16 since SMD-5549 (SMD-5600)

**What changed.**
- **test-live [7]** ("Chunk context survives capture, edit and a payload without it", 13 assertions) is removed. Each of its checks has a twin:
  - context through a capture, an edit and a bare payload: test-schema [14];
  - 022's rule, the windows staying while the label vouches for them: test-schema [23];
  - a thought found by its window, and not by an old window's after a label change: `server-portable/test-chunking.ts` [5b], through the server (test-schema [8b] finds a row through its chunk);
  - the server's windowed capture through Bun.sql: test-chunking and `test-chunk-context.ts`; an edit with windows carrying their context through Bun.sql: test-live [28]; no chunk outliving its thought: test-chunking [6] and `test-update-delete.ts` [6].
- **test-live [13]'s 4-argument row** (`existed` beside `chunks`, the named pointer not written) is removed with the window cleanup after it. test-schema [35] held the first half; its windowed first capture now names a pointer and its re-capture another, and the row asserts the re-capture writes none and returns the row's own (one row's conditions more, no new row).
- **References updated:**
  - test-live [4]'s, [11]'s, [15]'s and [17]'s notes on [7]'s old flake, and test-schema [14]'s note;
  - db/README's hnsw-graph passage and chunk-context note, and its 022 bullet, moved from what only the live suite catches to migration 022's row of the migrations table, with `test-upgrade.ts` [5], which that bullet alone described;
  - MAINTAINING's HNSW known-issue entry.

**Why.** SMD-5549 PR 3 (OB1 PR 1196) made test-schema run these writes. The copies saved almost no CI time ([7] took 1.2 s of the rest shard's 486 s in that PR's run); the gain is one fewer copy to keep in step when the 4-argument `upsert_thought` changes.

**Held.**
- test-live's rest shard, which holds [7] and [13], passes 1,283 of 1,283: 14 fewer than main's 1,297, [7]'s 13 assertions and [13]'s one.
- test-schema part 1 passes 1,488 of 1,488 with [35]'s pointer condition; a 4-argument form that writes the named pointer itself fails that row and no other (review pass 1's mutant).
- On the tree merged with main 9c1fc10df: test-schema 4,340 of 4,340 at both widths; the db, scripts, evals and server-portable typechecks, check-consistency, check-copies, check-unused, the changes self-check and commitlint pass.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Of the 14 removed assertions, one had only a partial twin: no row named a pointer through the 4-argument form | cold-read | test-schema [35]'s windowed re-capture names one and asserts none is written |
| 1 | db/README's 022 bullet under what only the live suite catches still described [7]; test-live [11], [15] and [17] still named it; the record and two notes pointed at the wrong twins (test-schema [23] for the found-by reads, test-update-delete [4] for an edit's windows) | cold-read | Each names where the fact is held now: test-chunking [5b] and [6], test-live [28] |
| 2 | The rewritten 022 bullet no longer belonged under what only the live suite catches: its rule is held by test-schema [23] and test-chunking [5b] | cold-read | Moved to migration 022's row of db/README's migrations table, with test-upgrade [5] |
| 2 | [35]'s pointer row could not tell "returns the row's own pointer" from "returns null": the row had none | cold-read | The first capture names a pointer; the re-capture names another and gets the first back |
| 3 | Nothing wrong in substance; the comment and doc paragraphs the earlier passes edited were left ragged, short lines beside long ones | cold-read | Reflowed, the same words |

A boyscout commit tidied this record: the references listed one to a line, the checks held stated as they stand on the tree merged with main, the changelog split. No code changed.

**Not taken.** The other PGlite-era tests, each checked for what it still holds that nothing else does: test-live [28] and [30] (their races, and lineage.ts's recipe end to end), the concurrency sections (two connections), [5d] (15,000 rows) and the test-upgrade legs PGlite sent there (nothing duplicates them).
