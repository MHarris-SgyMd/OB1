# 689. A record's review table is held to the page's header and its five words — check 16 reads it, and the 87 tables that said otherwise before the check are named, each by its own mark, and not read (SMD-5025)

**What changed.**

- **`reviewTables`, in `scripts/fragments.ts`,** reads a record's review tables: the header is `| Pass | Finding | Caught | Fix |` by its cells, every row has four cells, and each Caught cell is one or more of `cold-read`, `run-it`, `mutant`, `walkthrough` and `automated`, each once, with a comma and a space between. The five words are `scripts/commit-grammar.ts`'s own list, imported.
- **`fragmentProblems` runs it,** so check 16 and the release step both do, for every table but those `REVIEW_TABLE_ENTRIES` names.
- **`REVIEW_TABLE_ENTRIES` names 87 tables in 77 fragments,** each by its fragment's file and a mark of the table itself: eight hex digits hashed from its header line and its first row.
- **Check 16 holds the list:** an entry fails when its name is no fragment's or is given twice, when it has no mark, a mark of another shape or a mark twice, and when its file is in `changes/` without that table or with it as the page gives it.
- **`changes/README.md`** (the page, in this record) says what check 16 holds in a table, and which tables it does not read.
- **`deploy/orchestration/runner.Dockerfile` copies `scripts/commit-grammar.ts`** beside `scripts/fragments.ts`. The import runner's image is built from files named one by one, `db/ingest-records.ts` reads fragments there, and the image's `bun build` step resolves every import.

**Why.** SMD-4874 gave the table its header and its words on 2026-12-07 and took no check: review alone was to hold them. Its Verify read the records merged after it, on 2026-12-09; the counts here are that read's, taken again at 6464bcb5, four records on.

| Where the table was begun | Tables | In the page's words |
| --- | --- | --- |
| before the change merged (the page lets it keep its own words) | 4 | not judged |
| after it merged, on a branch that did not yet hold it | 3 | 1 |
| on a branch that held the new page | 21 | 20 |

The one of the 21 that differs is SMD-4867's: headed `Caught by`, six cells saying `cold read`, begun in its first review pass, 40 minutes after its branch's first commit, which held the new page. A second review pass and a tidy read followed and neither raised it. Its table has the same two differences as SMD-4715's fifth record, merged five hours before it. The maintainer took the check that SMD-4874 had weighed and declined, 2026-12-09.

**How the rule reads a record.**

- **A table is what GitHub shows as one** (GFM), as far as a reader of single lines can tell: a line with a pipe and, under it, a delimiter row of as many cells, each of hyphens with a colon at either end or none. Its rows run to the first blank line, heading, quotation, list item, rule or fence. The pipes at a line's ends may be left out.
- **A row's cells** are split at each pipe with no backslash right before it, as GitHub splits them: `\|` is a pipe in its cell, and so is the pipe of `\\|`. A pipe in a code span splits a cell too, so a row with one is told to write it `\|`.
- **A fenced block is not read** (CommonMark): backticks or tildes, to a line of as many or more of the same and nothing else, or to the end.
- **A line is read without the list markers it opens with,** spaces or tabs after each, so a fence's opener, a lead or a table may stand on a list item's own line. A fence's closer is read as written: with a marker before it, it is the block's text.
- **Which table is a review table** is taken from the records on main at 5f993955. It is a table whose header has a Pass cell and a Finding cell, in any letter case: 117 tables in the 131 fragments, 326 in the 530 numbered records. Or it is the first table under a `**Review passes` lead, before the next line that begins with bold or is a heading: two more in the fragments and 16 in the numbered records, each a review table under other headers.
- **A table headed otherwise is told so,** and its rows are not read until it is headed as the page gives. In a record with several review tables a problem says which it is of.

**Why the tables are named, and by a mark.** The page lets a table begun before SMD-4874 keep its own words, and a merged record is history. When a table was begun is in git's history alone, and a checker that asked git for it would need the whole history on every run. So the tables that said otherwise are named: 79 in 69 fragments on main, three of them begun after SMD-4874 merged; one in each of the seven pull requests of SMD-4446's third piece, begun on 2026-12-02 and open; and SMD-5032's. That one was begun after SMD-4874 too, has `positive-control` beside a right word in one Caught cell, and merged while this was in its fourth review pass. A file's name is not the table's: a name comes back after a release (`smd-2435.md` was numbered at 2.0.0 and merged anew a fortnight later), and a later pull request may add a table to a merged fragment. So each entry carries its table's mark, and any other table under that name is read. The other 40 review tables of main's fragments were in the page's words already, and are read like any new one.

**Held.** Check 16's own probes, in `checkFragments`:

- **The rule:** 29 texts it must pass and 55 it must refuse. Each text to refuse names every problem it must get, in order, and gets no other; seven more hold a message whole, to its last word.
- **The marks:** three, with their digits written out.
- **The list:** seven cases of a table and a name (the named table is kept, with a row added too; the same table under another name or none, another table under the name, a second table in the named fragment, and two tables in a fragment the list does not name are each told), and ten entries that are to give twelve problems, each held whole.
- **On the tree:** each named table in `changes/` is there and still differs: 79 on this branch's base, and SMD-5032's with them once the branch holds main's d706297a2.

**Measured after.** On the maintainer's Mac, in a private clone of this tree, at review pass 4 unless said.

- **A new fragment headed `Caught by`** fails, by its header, and the release step's dry run refuses the cut for it, exit 1.
- **SMD-5032's record, as main has it at d706297a2, put in this tree:** pass 3 fails it, by its fourth row, and the release step's dry run refuses the cut. With its entry the checker passes and the dry run plans the cut; with the entry's mark one digit off it fails twice, for the row and for the entry.
- **A fence that holds a line of `- ` and three backticks:** with the old shape quoted in it and the page's table after it, pass 2's reader refused the quoted table; with the page's table in it and the old shape after it, pass 2 passed the old shape unread. This passes the first and fails the second.
- **A pipe after two backslashes:** a row with one in a cell, four cells on GitHub, passes, and a row whose cell ends in two backslashes before its pipe, three cells on GitHub, fails. Pass 2's reader had both the other way. Each reading here was put to GitHub's own renderer, on made-up text.
- **The page's table in a bullet, the next bullet's marker followed by a tab,** passes; pass 2's reader took that bullet for a short row.
- **The import runner image's build step,** over exactly the files its Dockerfile copies: exit 0 with `scripts/commit-grammar.ts` among them, exit 1 without it. No image was built here; CI's full-stack job builds it.
- **The page's table in a bullet, the next bullet right under its last row** (at pass 2), passes; pass 1's reader took the bullet for a short row. A fence opened on a bullet's own line, then a table in the old words: pass 1's reader took the fence's end for its start and passed the table unread; this fails it.
- **A later fragment under a named file's name,** its table in the old words (at pass 1): the build passed it, and pass 1 fails it twice, for the table and for the entry whose table is gone. A second table in the old words added to a named fragment: the build did not read it, and pass 1 does.
- **The tree passes:** of main's 131 fragments, 69 hold a table that is named, and every other table is read. With SMD-4867's entry taken off, its fragment fails by its header. The 86 marks of the first three passes are the same under each pass's reader. Main at d706297a2, six records past this branch's base (137 fragments, 125 review tables), passes with SMD-5032's entry, and without it fails by that record's fourth row.
- **The release step's dry run** plans the cut, exit 0: it runs the same reader with the same list, and not the list's own rule.
- **Mutants: 123,** of the reader, the marks, the list and the list's rule. 120 fail the checker, four of them by stopping it. The three that pass are the three lines named below, which a clean tree does not reach.
- **Cost:** the reader over this branch's 132 fragments, main's 131 and this record, takes about 2 ms, the median of 21 runs (6 ms at pass 2, a row then read a character at a time); the checker takes ten seconds or so.
- **The checker passes on the tree and `scripts/` type-checks.**

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | the list named files, and a name comes back after a release: a later fragment under a named file, or a table added to one, was not read when its table was in the old words | cold-read, run-it | an entry names a table, by its fragment and a mark of its header and first row; an entry whose table is gone fails |
| 1 | an old table quoted in a fence set in under a bullet was refused, and a line that begins with a code span of three backticks hid a table: fences were read at the line's start alone, by one pattern | cold-read, run-it | fences are read line by line, as CommonMark gives them |
| 1 | a row of empty cells, and one of another count of cells, was taken for a delimiter row; a table with no pipe at its lines' ends was not seen | run-it | tables are read as GFM gives them |
| 1 | the lead was any line that begins `**Review pass`, wider than every description of it, and a bold lead in a bullet did not end it | cold-read | `**Review passes`, in a bullet or not, ended by a line that begins with bold or is a heading |
| 1 | 36 behaviours had no probe, among them one wrong word beside a right one, a short row, the header's first cell and a header in lower case under no lead; no probe read a message to its end | mutant | each probe names every problem it must get and no other; messages are held whole |
| 1 | a short row was told to escape a pipe; a table that the lead alone made a review table was not told so; a word given twice in a cell passed; a table's problem ended `(SMD-1804)` | cold-read | a message for each, a word once, and `(check 16, SMD-5025)` |
| 1 | the page said the list names the fragments that have a table begun before SMD-4874, where 21 such are read and three named were begun after, and gave "a comma between"; this record said two review passes followed SMD-4867's table, where one did | cold-read | each said as it is |
| 2 | pass 1's reader ran a table's rows on past a list item or a rule, where GitHub ends the table: the page's table with a bullet right under it was refused for a short row | cold-read, run-it | rows end at a list item and at a rule too |
| 2 | a fence opened on a list item's own line was not seen, so its end was taken for a start and what followed was not read | cold-read | a line is read without the list markers it opens with |
| 2 | a second entry for one name was dropped unseen, the list being a map; a mark given twice passed; a mark of the wrong shape under a name with no file passed; an entry's problem was filed under a file that is not there | run-it | the entries are read as written; `scripts/fragments.ts` is named where the file is not there |
| 2 | 26 behaviours had no probe: a fence closed by a longer run or by tildes, two backticks opening none, `\\` before a pipe, the lead at a line's start alone, a mark's digits; the list's messages were held by their first words | mutant | a probe for each; the list's eleven problems held whole |
| 2 | a problem did not say which table it was of, in a record with several | cold-read | "review table 2 of 3" |
| 2 | the reader's own comment said a table in an HTML comment is not read, which it is; this record said "the 86 tables written before the check", where 126 were and 86 said otherwise, and "eight tables under such leads", where five are | cold-read | each said as it is |
| 3 | the import runner's image copies `scripts/fragments.ts` by name and not the file it now imports: the image's build step could not resolve the import, and the local gate builds no image | cold-read | `runner.Dockerfile` copies `scripts/commit-grammar.ts`; the step run over the image's files |
| 3 | pass 2 read a fence's closer without its list markers, so a line of `- ` and three backticks inside a fence closed it: an old table quoted there was refused, and a real one after such a fence went unread | cold-read, run-it | a closer is read as written |
| 3 | pass 1 split a row at a pipe after two backslashes, where GitHub ends no cell at a pipe with a backslash right before it: a row of four cells was refused for a fifth and a row of three passed, and a probe held that reading | run-it | a row is split at each pipe with no backslash before it; the probe turned round |
| 3 | a tab after a list marker or a heading's mark was not read as one: a bullet so written right under a table was taken for a short row | cold-read, run-it | a marker takes spaces or tabs |
| 3 | eleven behaviours had no probe: a rule of asterisks or of underscores, an item numbered with a bracket or with ten, a marker alone, a number of ten digits as no marker, two hyphens as a row, the line that ends a table read as a lead | mutant | a probe for each |
| 3 | a short row's message did not say that a line right under a table is a row of it; an entry's problem filed under `scripts/fragments.ts` ran its name and its words together, in words no probe held; a mark in upper case was told to come off | cold-read, run-it | each says it; the tree's wording is the probe's |
| 3 | the reader's comment left out what reading a line without its markers costs, and three rules not taken; check 16's comment said "the tables written before", where 86 of 126 are named; this record named two stale branches and not the open pull request whose record the check refuses | cold-read, run-it | each said as it is |
| 4 | SMD-5032's record merged while this was in review, with `positive-control, cold-read` in a Caught cell: the branch would have failed check 16 on taking main | run-it | its table is named, the 87th; a merged record is not rewritten |
| 4 | nine behaviours had no probe: an item numbered with nine digits, a rule with words after it, a rule of underscores with tabs between, a heading's mark alone, a heading of the sixth level and a line of seven `#`, a name with no file and no mark | mutant | a probe for each |
| 4 | a short row's message did not name its other cause, a pipe with a backslash right before it; the reader's comment left out a line set further in than its table, a fence line at the margin after an item's fence, and a heading written over a rule; this record said a lead after a tab is none, which pass 3 had made one, and that the nine-digit cap had a probe, which held it from above alone | cold-read, run-it | each said as it is |
| tidy | the line that reads a record's tables stood inside the path rule's three lines, under that rule's comment; four probes said a bullet's "mark", which here is a table's; this record gave six of its seven cases of a table and a name, and "mended in a line" for an unmerged fragment without saying how | cold-read | the line stands above the path rule, with the same problems in the same order; "marker"; each said |

**Tidied while the files were open.** Nineteen items after the four passes, none in a line of code. In the comments of `scripts/fragments.ts`, nine: four comments wrapped as the file wraps its own, one of them now saying that a table's header is kept without its list markers; three blank lines where a comment changes its subject; and two words that could be read two ways. In this record, ten sentences. Then the corrections of the table's `tidy` row, which move one statement and change five strings in four probes, to no probe's verdict. Named and left: for two short rows a message reads "row 2, 4 of its review table has", and no probe gives two. After both, on the files as committed, each of the 123 mutants gave the verdict it gave before, and the moved statement gave the same problems in the same order for every fragment of the tree.

**Not taken.**

- **Rewriting the 79, or mending SMD-5032's cell once it had merged.** A merged record is history, and SMD-4874 decided none is rewritten.
- **A date in place of the entries.** It needs git's history; the entries need nothing, and say which tables.
- **Reading the Fix column, or which findings get a row.** The page gives a Fix cell words, a commit or both, and "a finding that changed the mechanism" is a judgement.
- **Requiring a table under the lead.** One fragment on main has the lead and prose under it. Whether passes are a table at all was SMD-4483's question.
- **A lead worded otherwise** (`**Review.**`, `**Review pass 1.**`, a heading). Eight review tables in the fragments stand under no `**Review passes` lead, five of them under leads worded otherwise; each has Pass and Finding cells and is found by them.
- **Reading a block by its indent.** The reader takes each line alone, trimmed. What that leaves is the fourth item below.

**What this does not hold.**

- **A review table under another header and no `**Review passes` lead.** Nothing says it is one, and it is not read. Some in the numbered records are so, under `**Review pass 1.**` or headed `| PR 2 pass | Finding | … |`; a reviewer found none in the fragments.
- **A table of another kind taken for a review table:** one put first under the lead, or one whose header happens to have a Pass cell and a Finding cell. It is refused by its header; under the lead, its message says how it was taken.
- **A bold phrase that is no lead, between the lead and its table,** which ends the lead; and a lead in `__`, with a tab between its two words, or in a task-list item, which is none. A table under other headers there is not read.
- **What only a block's indent says, or the line above.** A table in a quotation is not read. A table in an HTML comment or block, or set in four spaces under no list, is read, and a line set four spaces further in than the table above it is a row. A fence that its list item ends unclosed is taken to run on, a fence line at the margin after it is its closer, and a fence line set in four spaces opens and closes. A heading written as a line over a rule ends no lead. A line of raw HTML, or of prose set out of its list item, right under a table's last row is taken for a row. A number other than 1 that opens a line in a paragraph's middle is taken for a list marker, and a header and a delimiter row in two list items for a table.
- **Three of GitHub's rules, not taken.** A table of one column whose delimiter row has a colon and no pipe is not seen. A pipe alone right under a table ends it on GitHub, and is a short row here. A line of a no-break space alone is a row there, and ends the table here. No record on main has any of the three.
- **A second table whose header and first row hash to a named table's mark.** A reviewer built one; it is not read. The mark is 32 bits. Two tables with one header and one first row have one mark, and an entry names both; the list's rule judges such an entry by the first of them.
- **The numbered records.** 304 of their 342 review tables differ; they are not fragments and are not read.
- **A fragment on a branch not merged yet, written before this with a table in other words.** It fails when its branch takes main, until its table is put in the page's words. Of 30 branch tips not on main at d706297a2, two hold such a fragment of their own, both stale (`canary/smd-3117`, and an old copy of SMD-2893's); the fragments of the nine open pull requests pass. SMD-5032's was a third until it merged, and is named.
- **Three lines on a clean tree:** the one that reports a fragment's problems, the one that holds the list against the tree's fragments, and the label a table's problem ends in. Without any of them the checker passes, since no fragment of this tree has a problem and no entry fails.
- **The entries after a release.** Each names a file that is then numbered, and is passed over; nothing makes the list be emptied, and an entry fails only when a fragment takes its name again.
