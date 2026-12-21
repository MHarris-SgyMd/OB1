# 814. test-schema's third part — sections [60] to [94] on a database of their own, PR 3 (SMD-4732)

PR 3 of SMD-4732's six, as the plan on the ticket cuts them: [1]–[43] and [44]–[59] (PRs 1 and 2, merged), [60]–[94] (this PR), then [95]–[122], [123]–[142], and [143] on, the open tail, last.

**What changed.**
- **part-3.ts.** Sections [60] to [94], 35 of them, byte for byte as the entry held them. Above them: the imports they use, one directory deeper; `const db = await partBrain(import.meta.url)`; and a `brainHelpers(db)` line naming the helpers they use, `withoutWalkIndex` and `applyLastDefiner` among them, which [67] alone calls. Below them, `await partEnds(db, import.meta)`. None of the 35 reads a path from the file's own place, so no line inside them changed.
- **The entry.** It imports part 3 below part 2, under the comment the header's steps ask for, keeps the sections from [95] onward on its own `freshBrain()`, and states that range in its header and above `freshBrain()`. Its imports drop the names only [60] to [94] used, and its `brainHelpers` line drops the helpers only they used: `refused`, `captureAs`, `fpOf`, `applyLastDefiner` and `withoutWalkIndex`.
- **The checker.** Unchanged: part 3 names none of the documents check 47 lists and holds none of check 54's "Open Brain" lines.
- A script cut the range by the header's steps, and another held the result, as for PR 2: part 3's sections equal the entry's before, and the entry's 62 other sections and its tail are unchanged.
- **Citations stay.** By the header's rule: 41 lines outside the suite cite [60] to [94] by number, as `test-schema [N]` or `db/test-schema.ts [N]` (`git grep` within a line, changes/ and CHANGELOG.md aside; citations wrapped across lines are not counted, a migration's among them), 8 of them in migrations a release freezes.

**Why.** The entry was 2.0 MB. Part 3 takes about 0.5 MB of it (the entry is 504,634 bytes smaller, part-3.ts 505,849 bytes with its head) into a file of its own, whose sections run on a database no other range's sections write to.

**Held.**
- **The cut.** One run with four migrations broken, each read by one range alone (043, read by [42] in part 1; 049, by [45] in part 2; 087's comment on `board_findings_posted`, by [78] in part 3; 170, by [154] in the entry), failed one row in each of those four sections and nothing else; the four files were restored byte for byte after.
- **Every part runs.** `suiteEnds` holds that part 3 opened and ended in the entry's run; a part not imported fails a row there.
- The checker, the db and scripts typechecks, and check-unused pass.

**Measured after.**
- **Counts.** test-schema 4,197 of 4,197 at both widths, as main's (50109283e) at the default width, run side by side; part 3 alone 687 of 687.
- **Labels.** Against main's output at the default width, no label's wording changes. Lines differ in values a run prints, in the order of tied rows (which varies from run to run), in the line naming part 3's file as it starts, and in four values [95]'s row prints, on a database [60] to [94] no longer fill: for a capture-only key's actor, `hook-83`, the older and newer sides' actor kind and trust read `null` here, where main's run, with the `agent` row [84] had left, read `"agent"`; the row passes either way.
- **Time.** Three runs side by side: main at the default width 366 s; this branch 357 s at the default width and 347 s at 768. One run each resolves no gap this small; CI's legs are the measure.

**Review passes.** Three; no finding changed what runs (they were in this record and the commits' messages), and each pass's findings are in its commit.

**Not taken.**
- **The ranges after.** [95] on stay in the entry until their pull requests; a new migration's section still goes at its end.
- **What [95] onward no longer inherit.** Since PR 2 they ran on the entry's database after [60] to [94]; now they start on a fresh one. Two reviews' dumps of the catalog, settings and row counts after [94], against a fresh database's, agree (each checked against a second fresh database and the dump before [60], alike but for timestamps): every function body, constraint, comment and index is as shipped. What differs: EXECUTE revoked from PUBLIC on `ob1_forget_thought_body`, left by [60]'s restore, which re-applies 139 then 144, as [44]'s does in part 2 (a fresh database with those two re-applied reproduces it, either alone does not: SMD-5452); 19 tables' and 5 functions' ACLs written out with no privilege changed; session settings and two sequences; and rows: 6 agents and their keys, 4 left by [84] (hook-83's among them, the `agent` row [95] used to print) and 2 by [82], 51 embedding snapshots, and some 7,700 audit rows (the count varies from run to run). [95] onward pass without them. Inside part 3, the sections after [82] and [84] still see their agents (SMD-5438).

**Follow-ups.**
- SMD-5438, widened to part 3: sections inside a part see what the sections before them leave.
- SMD-5452: re-applying 139 then 144 revokes PUBLIC's EXECUTE on `ob1_forget_thought_body`, which a fresh migration run leaves granted by default.
