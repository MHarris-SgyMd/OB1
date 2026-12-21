# 810. test-schema's second part — sections [44] to [59] on a database of their own, PR 2 (SMD-4732)

PR 2 of SMD-4732's six, as the plan on the ticket cuts them: [1]–[43] (PR 1, merged), [44]–[59] (this PR), then [60]–[94], [95]–[122], [123]–[142], and [143] on, the open tail, last.

**What changed.**
- **part-2.ts.** Sections [44] to [59], 16 of them, byte for byte as the entry held them. Above them: the imports they use, one directory deeper; `const db = await partBrain(import.meta.url)`; and a `brainHelpers(db)` line naming the helpers they use. Below them, `await partEnds(db, import.meta)`. None of the 16 reads a path from the file's own place, so no line inside them changed.
- **The entry.** It imports part 2 below part 1, keeps the sections from [60] onward on its own `freshBrain()`, and states that range in its header and above `freshBrain()`. Its imports drop the names only [44] to [59] used, `subst` among those from support.ts; its `brainHelpers` line is unchanged, since [60] onward use every helper it names. Its header's cut steps now name the comment line above each part's import.
- **The checker.** Check 47's entries for CLAUDE.md and db/README.md name part 2 where they named the entry, and check 54's 85 "Open Brain" lines move to the entry for part 2's file: 71 in [44], the rest in [48], [54], [57] and [58].
- A script cut the range by the steps the entry's header gives, from the entry as main has it, and a second script held the result: part 2's sections equal the entry's before, and the entry's 97 other sections and its tail are unchanged.
- **Citations stay.** Elsewhere a section is cited by number, as `test-schema [N]` or `db/test-schema.ts [N]`: 26 lines outside the suite cite [44] to [59] so (`git grep` within a line, changes/ and CHANGELOG.md aside; citations wrapped across lines are not counted, a migration's among them), 8 of them in migrations a release freezes. Each names the suite, which the entry still is: it runs every part, and the log names each part's file above its sections. So none is rewritten, and the entry's header now says so for every cut. (PR 1 rewrote three to name part 1's file as well, two in evals/README.md and one in docs/vendored-disposition.md; they hold either way.)

**Why.** The entry was 2.5 MB. Part 2 takes about 0.5 MB of it (the entry is 516,991 bytes smaller, part-2.ts 518,623 bytes with its head) into a file of its own, whose sections run on a database no other range's sections write to, so they can run beside the others later.

**Held.**
- **The cut.** One run with three migrations broken, each read by one range alone (043's list of open tool names, read by [42] in part 1; 049's sentence on a capture key's scope, read by [45] in part 2; 170's refusal of an INVALID index, read by [154] in the entry), failed one row in each of those three sections and nothing else; the three files were restored byte for byte after.
- **Every part runs.** PR 1's `suiteEnds` holds that part 2 opened and ended in the entry's run; a part not imported fails a row there.
- The checker, the db and scripts typechecks, and check-unused pass.

**Measured after.**
- **Counts.** test-schema 4,197 of 4,197 at both widths, as main's (6831b2d19) at the default width, run side by side; part 2 alone 931 of 931.
- **Labels.** Against main's output at the default width, no label's wording changes. Lines differ in values a run prints, in the order of tied rows (which varies from run to run), in the line naming part 2's file as it starts, and in the plan that [62]'s label prints: `Index Scan using thoughts_pkey` here, `Bitmap Index Scan on thoughts_pkey` on main, on a database [44] to [59] no longer fill; the row asks for primary-key probes and takes either.
- **Time.** Three runs side by side on a loaded machine: main at the default width 609 s; this branch 621 s at the default width and 632 s at 768. One run each under that load resolves none of these gaps; CI's legs are the measure.

**Review passes.** Three; no finding changed what runs (two changed the cut steps in the entry's header, the rest this record), and each pass's findings are in its commit.

**Tidied while the files were open.** After the review passes, a tidy reader's 10 items and 1 of mine, all wording, in this record and the entry's header; none is code.

**Not taken.**
- **The ranges after.** [60] on stay in the entry until their pull requests; a new migration's section still goes at its end.
- **What [60] onward no longer inherit.** Since PR 1 they ran on the entry's database after [44] to [59]; now they start on a fresh one. Two reviews' dumps of the catalog and the row counts after [59], against a fresh database's, agree on 60 differing keys: three functions' bodies (`search_thoughts_current`, `entity_type_gate`, `ob1_record_derivation`) and seven comments not as shipped, two CHECKs, EXECUTE revoked from PUBLIC on `ob1_forget_thought_body`, 42 tables' ACLs written out with the owner's rights alone (no privilege changed), two sequences, and leftover rows (2,787 in `thought_audit`, 3 in `ob1_embedding_snapshot`, 1 in `ob1_agents`). SMD-5438 has the method and which section leaves each. [60] onward pass without them; the suite counts 4,197 in all. Inside part 2 the sections after a leaking one still see what it left: SMD-5438.

**Follow-ups.** SMD-5438: sections [44] to [59] leave superseded definitions installed for the sections after them.
