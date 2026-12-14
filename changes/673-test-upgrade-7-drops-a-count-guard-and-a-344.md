# 673. test-upgrade [7] drops a count guard and a 344-line comment that every migration PR edited and that caught nothing its own assertion does not (SMD-4728)

**What changed.** Section [7] plants a ledger of every migration over a schema built as far as 020, deletes 030's row, and asserts that a plain migrate run fails at 030, naming what it lacks and the `--reapply` remedy. Before that assertion stood two things:
- **A comment of 344 lines** naming every migration after 030 and its prerequisites, to argue that none of them could become the plain run's failure point.
- **A count guard:** 030 among the last N migrations, N 132 on main at 8fe55dc9, with N spelled out in its label. It failed when the next migration landed, so every migration PR raised N, fixed the label and added to the list. 25 change records name the guard (a search for its names with line breaks joined, two hits on other windows dropped), 095, 098, 140, 175, 205, 235 and 324 among them, most for raising it.

Neither caught anything the assertion does not. migrate.ts tries only the files its ledger lacks (held by [7]'s rows that skip 030 as recorded, and [11]'s), and the planted ledger lacks 030 alone, so of the core's files the plain run tries 030 alone. Were anything else the failure point, the assertion fails. Where the run reached a file, its label now quotes the run's first `FAILED:` line, which names the file, its leading `✗` dropped, ahead of the run's whole output; a refusal before any file shows in that output. The list becomes a paragraph saying this, and the guard goes. test-upgrade has 948 assertions where main has 949. Adding a migration no longer touches [7].

**Held.**
- **test-upgrade passes** on a scratch Postgres (`db/with-postgres.sh`): 948 assertions, the [7] rows among them.
- **A moved failure point fails the row and names its file.** A scratch copy of the tree, with a harness kept outside the repo: the planted ledger leaves out 022, and 022 raises an error on a through-020 schema whose ledger records 031. Run whole there, the plain-run row fails, and its label's first failure is 022's line: `022_capture_replaces_chunks.sql  FAILED: smd4728 mutant: …`. Twelve more rows fail with it, each in a section that plants the same ledger, so it lacks 022 too ([9], which deletes 031's row, stays green): the `--reapply --dry-run` row, nine plain-run refusals (049 to 070), and 075's and 078's up-front refusals.
- **Nothing the guard or the list held is lost.** Review pass 3 ran its mutants of `migrate.ts` (a plain run that tries recorded files, one that exits 0 after a failure, one whose failure line drops the file's name) and of `plantLedger` (031 left out, every file after 030 left out) on this branch and on main's [7]. Each failed the same rows on both. On main the guard failed in one run only: a stand-in 162nd migration, which this branch passes.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The label printed migrate's `✗` twice | cold-read | the glyph stripped |

**Tidied while the files were open.** [7]'s comment says the gap at 030 is made by the delete below it, and the record's prose reads more plainly; no behaviour changed.

**Not taken.** Review pass 2 suggested exporting `test-support.ts`'s `ANSI_SGR` for the label's colour strip. `test-upgrade.ts` already strips colour inline in two places, and the export would widen the change past [7].

**Follow-ups.** SMD-4996: no test holds that a plain run stops at the first file that fails. Review pass 3's mutant, which carries on past it (still exiting 1), passes every row here and on main, so the gap is older than this change.
