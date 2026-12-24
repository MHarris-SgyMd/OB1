# 838. test-schema's last part — sections [143] on as the open tail, and the entry left holding none, PR 6 (SMD-4732)

PR 6 of SMD-4732's six, as the plan on the ticket cuts them: [1]–[43], [44]–[59], [60]–[94], [95]–[122] and [123]–[142] (PRs 1 to 5, merged), and [143] on, the open tail (this PR).

**What changed.**
- **part-6.ts.** Sections [143] to [157], 15 of them, as the entry held them, and [158] and [159], which main took after the cut (OB1 PRs 1147 and 1145, migrations 174 and 175) at its entry's end and this PR's merges of main put here, as main held them. Above them: a docblock naming it the open tail, where a new migration's section goes, with what it uses added to the imports and the `brainHelpers(db)` line; the imports they use, one directory deeper; `const db = await partBrain(import.meta.url)`; and a `brainHelpers(db)` line naming the helpers they use. Below them, `await partEnds(db, import.meta)`. Its imports gain `createHash`, which [158] calls, and its `brainHelpers(db)` line `src` and `refused`, which [159] calls. Four lines inside the 15 changed: [148]'s four dynamic imports of a module beside db/, `import("../server-portable/…")`, now one directory deeper, `import("../../server-portable/…")`, as the header's steps had it.
- **The entry.** It holds no section. It imports parts 1 to 6 in order and calls `suiteEnds`; its imports are `EMBEDDING_DIM` and `suiteEnds` alone, and `freshBrain()` and its `brainHelpers` line are gone. Its header says a new migration's section goes at the end of the last part, today part-6.ts, with what it uses added to that part's imports and helpers line, and how a section there reads a path, a module beside db/ as `../../x` among them; and, in place of the steps to cut a range out of it, the steps to start part 7 after part 6 before part 6 reaches 1 MB, the agent runner's file gate (SMD-4967), the open tail's words moving with it.
- **support.ts.** A section put back in the entry, as before this PR, is refused where it can be. `freshBrain()` is no longer exported (only `partBrain()` calls it), so one on a `freshBrain()` of its own fails the db typecheck, as one naming a `db` the entry no longer declares already did. `partBrain()` fails one row for a file not directly in db/test-schema/ and holds it to no `partEnds`, so one on `partBrain(import.meta.url)`, which typechecks, fails the run (it passed before, its `partEnds` reporting ahead of `suiteEnds`). `partEnds()` from such a file closes its database, fails a row unless `partBrain()` refused it already, and marks no part ended, so the entry's `suiteEnds` still holds every part. It reports only when it is run alone and is not the entry, so a part file put in the wrong directory and run alone exits 1 on its row. One on a PGlite it makes itself with no `partEnds`, or one that reads no database, as [37] reads none, is refused by nothing.
- **The checker.** Check 47's entry for `docs/claim-validity.md` names part-6.ts, where [150] now names it, in place of the entry. Part 6 holds none of check 54's "Open Brain" lines.
- **Docs.** db/README.md says where a new migration's section goes; MAINTAINING.md says every section is in a part; docs/agent-runner.md's list of the source files over 1 MB names `server-portable/test-preflight.ts` in place of `db/test-schema.ts`, which was one until this ticket's cuts; it and scripts/agent-runner/size.ts's comment say the count of merged changes was taken over the four files then over that size.
- A script cut the range and another held the result: part 6's sections equal the entry's before but for the four rewritten lines, which it counts, and the entry's tail is unchanged.
- **Citations stay.** By the header's rule: 29 lines outside the suite cite [143] to [157] by number, as `test-schema [N]` or `db/test-schema.ts [N]` (`git grep` within a line, changes/ and CHANGELOG.md aside; citations wrapped across lines are not counted), 13 of them in migrations, 10 of those in migrations a release freezes.

**Why.** The ticket asks for a thin entry and a tail that is not one shared file every migration pull request appends to. The entry was 563,744 bytes at this PR's base; it is 4,273 now, and part-6.ts 606,860 with [158] and [159].

**Held.**
- **The cut.** One run with six migrations broken, each read by one part alone (043, read by [42] in part 1; 049, by [45] in part 2; 087, by [78] in part 3; 107, by [95] in part 4; 141, by [127] in part 5; 170, by [154] in part 6), failed one row in each of those six sections and nothing else; the six files were restored byte for byte after.
- **Every part runs.** `suiteEnds` holds that part 6 opened and ended in the entry's run; main's entry at the base (7ef1ef374), run beside the new part, passed the same 4,247 rows and failed that one row more.
- The checker, the db and scripts typechecks, check-unused and check-copies pass.

**Measured after.**
- **Counts.** test-schema 4,247 of 4,247 at both widths at the cut, as main's (7ef1ef374) at the default width, run side by side, and part 6 alone 348 of 348; on the merge with main at d691a1770, 4,269 of 4,269 at both widths, migration 174 adding 22 rows (20 in [158], one each in [1] and [2]), and part 6 alone 368 of 368; on the merge with main at 065943570, 4,285 of 4,285 at both widths, migration 175 adding 16 rows (14 in [159], one each in [1] and [2]), and part 6 alone 382 of 382.
- **Labels.** At the cut, from [95] on, against main's output at the default width, no label's wording changes. Values differ only in what a run prints anyway: ids, times, the order of tied rows, and the length of the mark [150] prints, which moves by a character or two between runs of the same code. The line naming the file as it starts names part-6.ts, where main's named db/test-schema.ts.
- **Time.** Three runs side by side: main at the default width 227 s; this branch 227 s at the default width and 210 s at 768. One run each resolves no gap this small; CI's legs are the measure.

**Review passes.** Five.

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A section put back in the entry on a `freshBrain()` of its own, as sections were written there before, typechecked and ran | run-it | `freshBrain()` no longer exported |
| 2 | One put back on `partBrain(import.meta.url)` typechecked and passed: its `partEnds` reported ahead of `suiteEnds` | run-it | `partBrain()` fails a row for a file outside db/test-schema/ |
| 3 | That refusal still marked the entry a part opened, so one with no `partEnds` got a second row telling it to add one | run-it | a file outside the parts is not marked opened, and its banner names its own path |
| 4 | One put back on a PGlite of its own, ending with `partEnds` as a part does, passed: `partEnds` reported and the run ended ahead of `suiteEnds`, so a part not imported raised no row and the count was named a part's | run-it | `partEnds()` from a file outside the parts fails a row unless `partBrain()` refused it already, marks nothing ended and does not report |
| 5 | Pass 4's change left a part file put in the wrong directory, run alone, printing its failed row and exiting 0: nothing reported | run-it | `partEnds()` from such a file reports when it is run alone and is not the entry |

The passes' other findings were in the header's steps, this record and the commits' messages, and each pass's are in its commit.

**Not taken.**
- **What [143] onward no longer inherit.** Nothing: since PR 5 they ran on the entry's own fresh database, every migration applied once, and part 6's `partBrain()` builds the same.
- **Open pull requests that add a section.** The ticket's plan held this PR for a window with none open; the maintainer chose to go ahead. OB1 PRs 1147 and 1145 merged while this PR was in review, each adding its section at the entry's end, and this PR's merges of main moved their [158] and [159] to part 6 (above). No open pull request adds a section or a migration now.
- **A part 7 now.** Part 6 is about 0.61 MB, a little past where the parts before it were cut; it starts its successor when it nears 1 MB, by the header's steps.
- **A part file in a subdirectory.** A file in a subdirectory of db/test-schema/ is no part: one the entry imports fails `partBrain()`'s row, but one it does not import raises no row, and the db typecheck does not read it.

**Follow-ups.**
- SMD-5438 holds for part 6 as for parts 2 to 5.
