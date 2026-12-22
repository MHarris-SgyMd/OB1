# 796. The pass's count of parts left at a moved text is the parts that wait — two cases noted during PR 2b-2 as not run were each wrong by one (SMD-4446)

PR 3b-4 of SMD-4446, on 3b-3: the leftovers PR 2b-2's tidy read noted for PR 3 and did not fix. They are in the pass (`db/consolidate.ts`, decide version 6) and its suite, not in the decision. PR 3b does not merge before SMD-4529 has landed.

**What changed.**

- **A row made by a write, where a REMOVAL then finds the text moved, is counted as left there.** The pass marked such rows where a later write found the move, and not where the removal of the pair's other part did. Past the bound on put-backs the summary was short by the row the last attempt made.
- **A waiting part an attempt records again keeps no outcome of the attempt before it.** Where the store refused another part of the same answer and no text moved, the pair's waiting parts were not tested and nothing gave them an outcome: a row left where a write found the text moved, then recorded again, was still counted as left, though it was gone. It is named where the write answers that it took the row's place, whatever exit the pair then takes.
- **A row for the reason a kept part's claim gives.** A part that is both named again in an item that makes no row and in an answer the pass did not read whole is kept as named again. The narthex row takes either of two claim texts, its two parts' order being the pool's, so no row held which.
- **Tidied in the suite:** three helpers of one shape are one (`sameRow`, with `waitsAsItWas` and `staysStale` over it); three ids kept on the stub's shared object that no stub reads are locals; a regex that read a count takes a sign, as its twin does.

**Why.** Each was noted in PR 2b-2's description. Two were marked as not run. Run here on PostgreSQL 16, both were real:

| Case | The summary said | Parts that waited |
|---|---|---|
| A text moves at each write of one part; the answer does not name the other, whose removal finds the move; at every attempt, past the bound | 1 left where a text moved | 2 |
| A write finds the text moved and the thought is put back; the next attempt records that row again and the store refuses the other part | 2 left where a text moved | 1 |

The line is the operator's count after a run. No part's row was wrong in either case.

**Held.** test-live [16d], three rows, each a pair of its own in the section's stub:

- **chancel:** one part, named again in an answer with two more such items than the pass keeps. The claim says which statement the answer names.
- **infirmary:** the first case of the table. The claim fails past the bound, in the removal's words, and the summary counts two.
- **hospice:** the second. The thought is put back once, the claim fails on the refusal, and the summary counts one.

The infirmary and hospice rows each failed before their fix, on the first run that had them. The chancel row has no fix under it: the two mutants it was written for (the reason, and the part's end, given only where the answer was read whole) each fail a row; the first stood against all 116 rows of PR 2b-2's suite.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The second fix named the row at one exit, the refused part's, and with it every waiting part the pair's writes had met, replaced or not; a row whose place was taken is gone at every exit | cold-read | One line where the write answers, for the replaced row alone, in place of the block |

Run after it: test-live [16] alone and the rest shard, 0 failed; the line taken out fails the hospice row.

**Not taken.** Three more cells the same reviewer read as likely wrong, none run: rows made for an earlier pair when a later pair finds the thought's own text moved, parts gone with a deleted thought, and a problem pair's waiting parts counted by an earlier attempt. The line is kept exit by exit, and each is one more exit: SMD-5307 asks for the count to be read from the store at the run's end.

PR 2b-2's note also lists "the fingerprint test twice (two mutants anchor on it)". I could not tell from the note which test it means, and changed nothing for it.

**Follow-ups.** SMD-5307: the pass's parts-moved line is kept exit by exit; read it from the store.
