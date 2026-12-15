# 652. `changes/README.md` gives a record's review table the shape the records have — the commit tags' five words for what caught a finding, and a `Fix` that is words, a commit or both, where it asked for `cold read` and the fix commit (SMD-4874)

**What changed.** "The shape of the record" in `changes/README.md`, its entry for review passes:

- **The header** is given: `| Pass | Finding | Caught | Fix |`.
- **Caught** takes the word a commit's `(caught: …)` tag takes: `cold-read`, `run-it`, `mutant`, `walkthrough` or `automated`. The page points at MAINTAINING.md's section for what each is, and says that CI is `automated`. A finding two of them caught names both with a comma, where a tag takes one. The page listed `cold read` / `run-it` / `mutant` / `CI`.
- **Fix** is what changed in a few words, or the fix's commit, or both. The page asked for "the fix commit".
- **A table begun before this** keeps its own words, in a row added later too: `cold read`, `CI`, or columns headed otherwise. The page also says that the table's shape is held by review alone.

Which findings get a row is as it was: one that changed the mechanism.

**Why.** The page asked for one thing and many records did another, so a reviewer who read a new record against the page raised a finding that the records beside it shared. Two reviewers of SMD-4628 did. Counted on main on 2026-12-07 by a script that reads each review table of `changes/*.md` in these readings:

- **A review table** has a header with a cell that is the word Pass and one that is the word Finding, in either case. The 22 tables whose first header cell has the word pass in it and that are headed otherwise (`PR 2 pass`, `Pass | Angle | Findings`, `Pass | Found | …`) are not counted.
- **The Caught column** is one headed Caught or Caught by. A cell holds a word that is anywhere in it, and is a word that is all of it.
- **A commit** is a run of seven or more hex digits that git names a commit; a cell of one or several, with only separators between, is a commit alone.

| What | Count |
| --- | --- |
| records, numbered and fragments | 631 |
| records with a review table | 372: 295 numbered, 77 fragments |
| review tables, and their rows | 414, and 5,513 |
| tables headed exactly `\| Pass \| Finding \| Caught \| Fix \|` | 253 |
| tables whose last column is headed `Fix` or `fix` | 389 |
| …cells of that column, and those that hold a commit | 5,305, and 1,960 |
| …cells that are a commit alone, and cells with no commit | 1,713, and 3,345 |
| …tables with a commit in some cell of it, and with none | 143, and 246 |
| tables whose last column is headed for a commit (`Fix commit`, `Commit`, `Fix (commit)`) | 13 |
| tables whose last column is Caught: no Fix column, and Fix before it | 8, and 4 |
| Caught cells that hold `cold read` | 2,597 |
| Caught cells that hold `cold-read` | 543 |
| Caught cells that are `walkthrough`, `automated`, `CI` | 283, 32, 13 |

- **The fix** is given both ways. Under a `Fix` heading, 1,960 cells of 5,305 hold a commit and 3,345 do not, 20 of them a dash and the rest words; the page allowed only the first. The ticket's "8 of 329 give a commit, the rest prose" read the headings of the 329 records a grep found a table in, on 2026-12-04.
- **The spelling** is the old page's in 2,597 cells and the tags' in 543; two of the tags' five words, which 315 cells are, were not on the page's list.
- **The heading for a commit is recent.** Of the 13 tables headed so, 11 are in nine fragments first committed from 2026-12-01 to 2026-12-06.

**Held.** Nothing: the page is held by review, as it was. The ticket's Verify is a later read, of the next ten records merged after this.

**Measured after.** Of the 77 fragments on main, 43 have the page's header on every table, 25 have every Caught cell made of the five words alone, joined by a comma, and 18 have both; of the 295 numbered records, 26 have both. Of the 5,305 cells under a `Fix` heading, 20 are a dash; the rest are words, a commit or both, which is what the page asks of a table begun since. The page's list of the shape renders as before, no item wrapped in a paragraph (Bun's renderer).

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | the page gave Fix as words, with a commit beside them if wanted, and the record said 13 tables of 414 gave a commit: that read the headings. Under a `Fix` heading 1,960 cells hold a commit and 1,713 nothing else | run-it | Fix is words, a commit or both; the counts by cell |
| 1 | "a record merged before" left two cases open: a fragment written under the old page and merged after, and a row added to a merged table | cold-read | a table begun before keeps its own words, in a later row too |
| 1 | "names both" beside "the word a tag takes": a tag takes one word, and no joiner was given | cold-read | a comma, and that a tag takes one |
| 1 | a blank line before the entry's closing paragraph made the page's whole list loose: each of its eight items wrapped in a paragraph, none before | run-it | the paragraph moved above the nested list |
| 1 | "No check reads the table" was true of its shape only: checks 15 and 16 read its lines as record text | cold-read | "the table's shape is held by review alone" |
| 2 | moved above the list, the paragraph ended on the older tables, and "Its last two cells:" then read as theirs, against "keeps its own words" | cold-read | "In a table begun since, the last two columns:" |
| 3 | "begun before SMD-4874" gave a reader a ticket and no way to place a table by it | automated | "of December 2026" |

**Tidied while the files were open.** One sentence of this record. A tidy reader found nothing to tidy in the page's entry.

**Not taken.** With the maintainer, 2026-12-07: the page moves to the records, and no check is added.

- **A check on a new fragment's table,** its header and its Caught cells. The table is read by people; `scripts/mechanism-yield.ts` reads the commit bodies.
- **Rewriting the merged records.** 328 of the 372 differ, in a header or a Caught cell, from what the page asks of a table begun since. The page lets them be.
- **A place in the table for what holds a finding,** as a tag's `held` has. Some records write it in the Caught cell; the page does not ask for it.
- **A rule for which findings get a row** other than the page's. A reviewer of SMD-4628 counted 128 of 886 rows that name a fix to the record itself; the page's rule stands, and SMD-4483 has the wider question of the record's shape.
