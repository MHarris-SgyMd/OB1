# 860. test-schema drives the 4-argument upsert_thought and the edit with windows where it read their source on PGlite, takes the MERGE back from test-live, and reads its own connection's locks, PR 3 (SMD-5549)

PR 3 of SMD-5549, the ticket's step 3.

**What changed.**
- **Source pins replaced by real tests.** Each section below read a function's source, or wrote chunk rows by hand, because PGlite's WASM build crashed on any chunk row written through the 4-argument `upsert_thought` (part-1.ts and part-2.ts):
  - **[14]** (013): a windowed capture stores a chunk's context and NULL for one without; an edit carries the context through; a payload with no context key is stored bare. Out: the two reads of both bodies for `elem->>'context'`.
  - **[23]** (022): the windows come from a 4-argument re-capture at the row's own label and vector, each checked written, and the 4-argument form replaces the windows with the caller's at the same model and another. Out: the read of its body.
  - **[33]** (033): a windowed capture, held open, holds the fingerprint's advisory lock and no other of the write path's. Out: the read of its body for 013's context; the read that it takes no lock and carries no sentinel of its own stays, since pg_locks lists a lock once however often it is taken.
  - **[35]** (035): the 4-argument form says `existed` beside `chunks`, false then true. Out: the read of its body for the delegation.
  - **[43]** (046): a windowed capture stamps one capture event with the event declared on it. Out: the read of its body.
  - **[56]** (060): the 4-argument form appends one capture event, projects the row with its vector and label and writes its windows; an edit with windows is one update event and replaces them. Out: the read of its body.
  - **[57]** (061): the windowed capture records its set under `capture`, from the envelope's recipe or the label alone marked undeclared; an edit with windows records it under `edit` at the new text; an edit without windows, a re-capture at another label and a 4-argument re-capture with no windows at the same label drop it. Out: the read of three bodies for the record line.
  - **[71]** (080): a windowed row re-captured under 'keep' through the 4-argument form, with other windows, keeps its own and their lineage row and says it wrote none. Out: the read of the body's order, 'keep' before the windows' DELETE.
  - **[8b]** and **[58]**: the chunk-only row and the fixture's windows go through the functions, not an INSERT by hand.
  - **[19]** (018): the second twin's re-embed sends its windows, as db/reembed.ts does, and they are written; the section had passed no chunks at all.
- **The MERGE comes back.** test-live [33]'s pair — a writable CTE and a MERGE that delete a thought and update its successor into another ticket — is test-schema [62]'s, after its seeded sequences, held to 058's formulas as well as the head. PGlite's 17.5 had dropped the MERGE's own UPDATE rows from the transition table.
- **The lock reads filter on `pid = pg_backend_pid()`** (parts 1, 3, 4, 5, 6). PGlite gave every lock a null pid, so a read could not name its connection; on PostgreSQL 16 it can, and each read says whose locks it counts — its own connection's, not another brain's the part opens. A precision, not a fix: two runs at once on one server are not supported (suite-database.ts), so no other run's locks were being counted.
- **Comments.** Every comment in test-schema's parts, test-live and test-upgrade that placed the suite on PGlite now says what holds on PostgreSQL 16, or says PGlite in the past: the clock's grain, "one session", the WASM crash, "a second PGlite", the catalog write, the C collation. The sleeps that order writes stay; their comments say they make the order certain at any clock's grain. db/README's note that the suite does not assert chunk context is rewritten.

**Why.** The ticket's step 3: PR 2 dropped PGlite, so nothing keeps these sections from running what they check.

**Held.**
- test-schema passes on PostgreSQL 16 at both widths, 4,340 of 4,340 each; main at 8ecd27510 counts 4,324. The 16 more are the rows above less the source reads they replace: [14] +2, [23] +1, [33] +1, [56] +1, [57] +5, [58] +2, and [8b], [19], [62] and [71] +1 each; [35] and [43] replace one read with one row.
- Every new row ran at both widths, and prints what it compares.
- **Mutants** (review passes 1 and 2), each failing the rows named: the 4-argument form dropping a chunk's context, and update_thought dropping it ([14]); the 4-argument form taking a lock of its own, or the fingerprint's itself ([33]); dropping `existed` ([35]); writing no windows (17 rows of part 1, and part 2's); update_thought writing none ([14], [19]); the windows' row recorded under another name, an edit recording it under `capture`, an edit or a 4-argument re-capture keeping it ([57]); the 4-argument form ignoring 'keep' ([71]); the MERGE updating nothing ([62]).
- test-live's rest shard, which holds [33], passes 1,297 of 1,297: one fewer than PR 2's 1,298, the pair that moved.

**Measured after.**
- **Time:** on a loaded Mac the suite took 5 min 9 s at the default width, as main's did alone (5 min 10 s); the rows added are a few writes each.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | [33] said the 4-argument form takes its lock "once", which pg_locks cannot show (it lists a lock once however often it is taken), and the source read it replaced was the only check that the body takes none of its own | cold-read, mutant | The read for no lock call kept beside the lock read; a body taking the fingerprint's lock itself fails it |
| 1 | [57] no longer held the 4-argument form's DELETE of the windows' row: a set with windows replaces the row through the writer's upsert anyway | cold-read, mutant | A 4-argument re-capture with no windows at the same label drops the windows and their row; with the DELETE gone it fails |
| 1 | [56] read `row.vec !== null` where every other row in the section compares the vector exactly | cold-read | `=== unit(3)` |
| 1 | With the 4-argument form writing no windows, part 2 crashed at [58]'s `!` read of the windows' row, hiding every row after it | mutant | `?.` there, so it fails as a row |
| 1 | test-upgrade said PGlite's pg_locks listed no locks (it gave them no pid); part 6's plan comment made a claim about PostgreSQL 16's plan nobody measured; the record put [19] among the hand-planted windows and [9] among the notes changed | cold-read | Each mended |
| 2 | [71] still read the 4-argument form's 'keep' from the body's order, a pin of PGlite's time the plan had missed | cold-read, mutant | A windowed row re-captured under 'keep' with other windows keeps its own and their lineage row; with the return gone it fails |
| 2 | The record and a part-5 comment gave the pid filter a false reason (another run's locks): suite-database.ts supports one run on a server at a time | cold-read | Called a precision, not a fix |
| 2 | "Not taken" named one of the legs PGlite had sent to test-upgrade and test-live, and [149]'s plan-clause reads gave no current reason | cold-read | Every such leg named, with why it stays; [149] says a brain this small plans no index scan and [20cz] measures the plan |
| 2 | Five comments still implied test-schema is no real Postgres, or gave a wrong reason: part 1's now() note, its delete note, the SET standing in for ALTER ROLE (a role's setting applies at the next login), [33]'s note of what the lock read cannot see; part 2's tie-break note; part 5's [20cq] note | cold-read | Each says the real reason |
| 3 | No flake found: parts 1 to 3 run twice at the default width and once at 768 agreed on every new row. Left over: test-live [33]'s cleanup still counted the moved pair's `G-%` heads; four new rows printed nothing of what they compared | run-it | The clause gone; each row prints its values |

A boyscout commit tidied what the passes left, no behaviour change: [57]'s empty-set re-capture goes through its section's own capture helper and its three drop rows share one reader of what is left (the DELETE mutant re-run, still killed); [23]'s plant tally is read from the plants' list, and its helper no longer shadows `four`; [62]'s row helper sits outside its loop; this record's sections are in order.

**Not taken.**
- **test-live's sections stay.** [7], [9], [13], [28] and [30] drive the same writes through Bun.sql, the server's driver, whose jsonb binding test-schema's node-postgres does not share; [7]'s, [13]'s, [28]'s and [30]'s notes say so now, not PGlite. The concurrency sections ([6b], [6c], [6e], [6l], [8], [23c] and [28]'s races) need two connections, and a test-schema brain is one.
- **What PGlite sent to test-upgrade and test-live without a second connection stays there**, each already on PostgreSQL 16: test-upgrade [16]'s INVALID-index flips, [20ce]'s lock count, [20cq]'s level refusal and the locks held inside the settle, [20cz]'s plan of `settled_parts_on` (so test-schema [149] still reads its two plan clauses from source: a brain this small plans no index scan), [20da]'s handler states and [20dc]'s name classes and microseconds; test-live [48]'s capture-time tie-break and [5d]'s skip of the filtered gate, which needs 15,000 rows at each width in the schema job (test-schema [8e] holds the shape on a small table). Bringing them back would duplicate rows that already run on the engine they need.
- **The sleeps** between writes whose order a section asserts: a microsecond clock makes a tie unlikely, not impossible.
