# 828. test-schema's fifth part — sections [123] to [142] on a database of their own, PR 5 (SMD-4732)

PR 5 of SMD-4732's six, as the plan on the ticket cuts them: [1]–[43], [44]–[59], [60]–[94] and [95]–[122] (PRs 1 to 4, merged), [123]–[142] (this PR), then [143] on, the open tail, last.

**What changed.**
- **part-5.ts.** Sections [123] to [142], 20 of them, byte for byte as the entry held them. Above them: the imports they use, one directory deeper; `const db = await partBrain(import.meta.url)`; and a `brainHelpers(db)` line naming the helpers they use. Below them, `await partEnds(db, import.meta)`. None of the 20 reads a path from the file's own place, so no line inside them changed.
- **The entry.** It imports part 5 below part 4, under the comment the header's steps ask for, keeps the sections from [143] onward on its own `freshBrain()`, and states that range in its header and above `freshBrain()`. Its imports drop the eight names only [123] to [142] used: `readdirSync`, `grantPresenceSql`, `grantedObjects`, `UPDATE_THOUGHT_SIGNATURE`, `createHash`, `subjectKeyValid`, `unscopedKey` and `subjectRepoValid`. `TABLE_COMMENT_SQL`, which only they used at this cut's base, stays: main's [157], merged in after, calls it. Its `brainHelpers` line is as main's.
- **The checker.** Unchanged: part 5 holds none of check 54's "Open Brain" lines, and names one document, `docs/claim-validity.md` in [140], only in a comment, the one place check 47 does not read; check 47's entry for that document stays with the entry's [150].
- A script cut the range by the header's steps, and another held the result: part 5's sections equal the entry's before, and the entry's 14 other sections and its tail are unchanged (at the cut; main, merged in since, edits [153] and adds [157]).
- **Citations stay.** By the header's rule: 31 lines outside the suite cite [123] to [142] by number, as `test-schema [N]` or `db/test-schema.ts [N]` (`git grep` within a line, changes/ and CHANGELOG.md aside; citations wrapped across lines are not counted), 17 of them in migrations a release freezes.

**Why.** The entry was 1.0 MB at the cut, and is 1.07 MB on main now. Part 5 takes about half of it (the entry is 505,516 bytes smaller at the cut and 505,497 on the merge, which keeps `TABLE_COMMENT_SQL`; part-5.ts 506,536 bytes with its head) into a file of its own, whose sections run on a database no other range's sections write to. What stays, [143] on, is the open tail the last PR cuts.

**Held.**
- **The cut.** One run with six migrations broken, each read by one range alone (043, read by [42] in part 1; 049, by [45] in part 2; 087, by [78] in part 3; 107, by [95] in part 4; 141's comment on `ob1_entity_has_open_priority`, by [127] in part 5; 170, by [154] in the entry), failed one row in each of those six sections and nothing else; the six files were restored byte for byte after.
- **Every part runs.** `suiteEnds` holds that part 5 opened and ended in the entry's run; main's entry, run beside the new part, passed the same rows (4,197 at the cut, 4,247 on the merge) and failed that one row more.
- The checker, the db and scripts typechecks, and check-unused pass.

**Measured after.**
- **Counts.** test-schema 4,197 of 4,197 at both widths at the cut, on main at 0c8bbb2cf, and 4,247 of 4,247 at both widths on the merge with main at d7c204c1f, whose migration 173 adds 50 rows (48 in its [157], one each in [1] and [2]); part 5 alone 367 of 367.
- **Labels.** From [95] on, against main's output at the default width, at 0c8bbb2cf and again at d7c204c1f, no label's wording changes. Values differ in what a run prints anyway (ids, times, the order of tied rows), and in rows of [143] onward that read a database [123] to [142] no longer fill: [144] counts no claim left by earlier sections, where main's run counted 1; [156]'s scans count fewer findings; and the transaction ids [147] and [152] print are lower. Each row passes either way.
- **Time.** Three runs side by side at the cut, on a machine busier than for PR 4's: main at the default width 692 s; this branch 722 s at the default width and 691 s at 768. On the merge: main 286 s; this branch 278 s and 271 s. One run each resolves no gap this small; CI's legs are the measure.

**Review passes.** Three.

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Main took OB1 PR 1157 after the cut; its [157] calls `TABLE_COMMENT_SQL`, which the cut dropped from the entry's imports, so the merge was clean as text and the db typecheck failed | cold-read | main merged in, the import kept |

The passes' other findings were in this record and the commits' messages, and each pass's are in its commit.

**Not taken.**
- **The range after.** [143] on stay in the entry until the last pull request; a new migration's section still goes at its end.
- **What [143] onward no longer inherit.** Since PR 4 they ran on the entry's database after [123] to [142]; now they start on a fresh one, and pass at both widths. A snapshot of the catalog, settings and row counts after [142], against a fresh database's (two fresh ones differ in nothing, and the part's own database before [123] is as fresh), shows what they no longer see. Five functions stood at older definitions, with their comments: `assert_priority` and `clear_priority` at 138's, left by [125], and `ob1_priority_review` and `review_priority_finding` at 142's, left by [128], all of them shipped by 172; and `ob1_work_claim_json` at 152's, left by [137]. A sixth stood beside the shipped one: 151's six-argument `review_settled_part`, left by [139], which 171 replaced with a seven-argument one; its ACL the default, PUBLIC could execute it. A role stood that no migration makes, `ob1_fg130_exec`, left by [131]. EXECUTE was revoked from PUBLIC on `ob1_forget_thought_body`, left by [123]'s `restoreShipped("merge_entities")`, which re-applies 139 then 144 (SMD-5452). Three other comments stood at older text: `query_log.filter`'s, `priority_findings`' and `thought_facets`'. On the merge with main a fourth did too, `supersession_proposals`', left by [139]: its opening `restoreShipped`, run on a fresh merged database, re-applies 15 files, 067 among them, which writes the older text, and not 102, which writes the shipped one. 32 tables' ACLs were written out as the owner's default, no privilege changed. Thirteen `ob1.*` session settings read empty, not unset. Eight sequences had moved, and 21 tables held rows, among them 747 audit rows, 257 priority statements and 216 thoughts. Constraints, indexes, triggers, views and columns were as a fresh database's. The values under Labels follow from these, and the transaction ids from the fewer transactions run before [143].
- **A comment that names another part's section.** [156] puts back the shipped `assert_priority`, `clear_priority`, `ob1_priority_review` and `review_priority_finding` because, its comment says, the sections before re-apply them at 138's ([125]) and 142's ([128]); those two now run in part 5. On a fresh database, and on the entry's database after [143] to [155], where [156] runs, the call re-applies 172 alone and changes nothing in the catalog: a backstop now. The comment stays, as citations do.
- **Open pull requests that add a section.** Each adds its section at the entry's end. OB1 PR 1145's takes `src` and `refused` from `brainHelpers` by its own edit of that line (`src` left it in PR 4). OB1 PR 1147's calls `createHash`, whose import this cut drops: when it merges main it must add `import { createHash } from "node:crypto";` back, and until it does the db typecheck names the line.

**Follow-ups.**
- SMD-5438 holds for part 5 as for parts 2 to 4: sections inside a part see what the sections before them leave, the older definitions, the extra function and the role above among them.
- SMD-5452: [123]'s `restoreShipped("merge_entities")` re-applies 139 then 144 too, and leaves the same revoke.
