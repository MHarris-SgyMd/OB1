# 822. test-schema's fourth part — sections [95] to [122] on a database of their own, PR 4 (SMD-4732)

PR 4 of SMD-4732's six, as the plan on the ticket cuts them: [1]–[43], [44]–[59] and [60]–[94] (PRs 1 to 3, merged), [95]–[122] (this PR), then [123]–[142], and [143] on, the open tail, last.

**What changed.**
- **part-4.ts.** Sections [95] to [122], 28 of them, as the entry held them. Above them: the imports they use, one directory deeper; `const db = await partBrain(import.meta.url)`; and a `brainHelpers(db)` line naming the helpers they use. Below them, `await partEnds(db, import.meta)`. Two lines inside them changed, the first since PR 1's: each read a migration through the entry's own place, `` new URL(`./migrations/${file}`, import.meta.url) ``, which from part 4's would name a directory that does not exist; each now reads `join(MIGRATIONS, file)`, support.ts's `db/migrations`, the directory the old line reached.
- **The entry.** It imports part 4 below part 3, under the comment the header's steps ask for, keeps the sections from [123] onward on its own `freshBrain()`, and states that range in its header and above `freshBrain()`. Its imports are unchanged: the sections after [122] use every name. Its `brainHelpers` line drops `src`, which only [95] to [122] used.
- **The checker.** Unchanged: part 4 names none of the documents check 47 lists and holds none of check 54's "Open Brain" lines.
- A script cut the range by the header's steps, and another held the result: part 4's sections equal the entry's before but for the two rewritten lines, which it counts, and the entry's 34 other sections and its tail are unchanged.
- **Citations stay.** By the header's rule: 41 lines outside the suite cite [95] to [122] by number, as `test-schema [N]` or `db/test-schema.ts [N]` (`git grep` within a line, changes/ and CHANGELOG.md aside; citations wrapped across lines are not counted), 20 of them in migrations a release freezes.

**Why.** The entry was 1.5 MB. Part 4 takes about 0.5 MB of it (the entry is 500,096 bytes smaller, part-4.ts 501,047 bytes with its head) into a file of its own, whose sections run on a database no other range's sections write to.

**Held.**
- **The cut.** One run with five migrations broken, each read by one range alone (043, read by [42] in part 1; 049, by [45] in part 2; 087, by [78] in part 3; 107's comment on `ob1_listing_walk_fits`, by [95] in part 4; 170, by [154] in the entry), failed one row in each of those five sections and nothing else; the five files were restored byte for byte after.
- **Every part runs.** `suiteEnds` holds that part 4 opened and ended in the entry's run; main's entry, run beside the new part, failed that one row and no other.
- The checker, the db and scripts typechecks, and check-unused pass.

**Measured after.**
- **Counts.** test-schema 4,197 of 4,197 at both widths, as main's (9b9c28049) at the default width, run side by side; part 4 alone 438 of 438.
- **Labels.** From [95] on, against main's output at the default width, no label's wording changes. Values differ in what a run prints anyway (ids, times, the order of tied rows), and in rows of [123] onward that read a database [95] to [122] no longer fill: [128]'s and [156]'s scans count fewer findings, [134]'s sequence number and the transaction ids [133], [147] and [152] print are lower, and [151] reads `null` for a table's ACL, where main's run had it written out as the default. Each row passes either way.
- **Time.** Three runs side by side: main at the default width 338 s; this branch 322 s at the default width and 315 s at 768. One run each resolves no gap this small; CI's legs are the measure.

**Review passes.** Three; no finding changed what runs (they were in this record and the commits' messages), and each pass's findings are in its commit.

**Not taken.**
- **The ranges after.** [123] on stay in the entry until their pull requests; a new migration's section still goes at its end.
- **What [123] onward no longer inherit.** Since PR 3 they ran on the entry's database after [95] to [122]; now they start on a fresh one, and pass at both widths. A review's snapshot of the catalog, settings and row counts after [122], against a fresh database's (two fresh ones differ in nothing), shows what they no longer see. Three functions stood at older definitions, with their comments: the ten-argument `agenda` at 129's, left by [117], and `ob1_deliverable_events_guard` and `thought_facets_validate` at 134's, left by [121]; and `priority_assertions`' comment at 116's, left by [104]. EXECUTE was revoked from PUBLIC on `ob1_forget_thought_body`, left by [97]'s `restoreShipped`, which re-applies 139 then 144 (SMD-5452). 42 tables' ACLs and one sequence's were written out as the owner's default, no privilege changed. Ten `ob1.*` session settings read empty, not unset. Six sequences had moved, and 16 tables held rows, among them 935 audit rows, 167 priority statements, 55 open items and 48 work claims. Constraints, indexes, triggers, views, columns and roles were as a fresh database's. The values under Labels follow from these, and the transaction ids from the fewer transactions run before [123].
- **Comments that name another part's section.** [124], [126] and [132] give [117] or [103], now in part 4, as the reason for a call. [126]'s first `restoreShipped("claim_work")` and [132]'s were backstops before this cut too ([103] restores the last definer's itself) and change nothing on a fresh database; [126]'s second undoes its own re-apply of 140. [124]'s re-apply of 137 is still needed, though the reason its comment gives no longer holds: it replaces the shipped `agenda` with 137's, the form the section tests. The comments stay, as citations do.

**Follow-ups.**
- SMD-5438 holds for part 4 as for parts 2 and 3: sections inside a part see what the sections before them leave, the three older definitions above among them.
- SMD-5452: [97]'s `restoreShipped` re-applies 139 then 144 too, and leaves the same revoke.
