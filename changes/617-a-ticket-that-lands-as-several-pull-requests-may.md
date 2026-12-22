# 617. A ticket that lands as several pull requests may give each a record of its own — a full record need not be made to fit by joining its lists (SMD-4630)

**What changed.**
- **The name.** A fragment is `smd-NNNN.md`, or `smd-NNNN-<piece>.md` for one pull request of a ticket: the piece in lower-case words joined by dashes, a letter first, `smd-2435-pr-3c-2.md`. No number in the name has a leading zero, so a number has one spelling: `smd-09.md`, which passed alone and made `smd-9.md` beside it a second fragment, is now a stray, and the rule against a second fragment is gone with the pair. `scripts/changes-index.ts` holds the one pattern, `FRAGMENT_NAME`, and its rule in words, which two refusals quote. The fragment check (`scripts/fragments.ts`), the release step and the landing check (`scripts/check-landing.ts`) read the pattern from there; it had been written out again in three places.
- **A title of its own.** Check 15 refuses a fragment whose title another fragment or a numbered file has. The release step reads a pending fragment titled as a numbered file as a cut that stopped half-way, as it did; its refusal now also says what to do when the file is a released record.
- **The order at a cut.** Fragments are numbered in the order they arrived on main. Those of one merge go by name, a run of digits read as its number (`fragmentOrder`): by ticket, a ticket's `smd-NNNN.md`, then its pieces, `pr-2` before `pr-10`. Pieces not numbered alike go by the alphabet.
- **The fragment check** refuses a path to a piece's fragment, as it does a path to any fragment (SMD-2047), and holds a piece's fragment to a ticket its front matter lists. A stray's name quoted as a path is no path to a fragment.
- **The refusals' words.** A record over the cap is told that a pull request with no room ships a fragment of its own; a stray name and a landing with no fragment are told what a name must be, and the landing's names a record it did add under a name that is no fragment's.
- **`changes/README.md`** says the rule, under "A ticket that lands as several pull requests". `CONTRIBUTING.md` and `MAINTAINING.md` name it in a clause each.
- **SMD-2435's record is five files,** one for each pull request since the last release. Each holds its cut's sections as main had them, with these differences:
  - Six paragraphs that two later pull requests had joined are the lists they were, 29 items, word for word. A seventh list, joined inside an item, is a list again in main's words: five items, where it had six before one was folded into the first.
  - PR 3c-3's "Measured" paragraph, six bold-led items written as one line of 4,303 characters, is a list of the six.
  - PR 3c-1's review section is the one it merged with, 32 rows. PR 3c-2 had cut the rows to 15, and its first review pass put four findings back, in a sixteenth row and in rows that stood.
  - Each file has a changelog line, a title and an opening line of its own. The first file's changelog line and title are the ones it merged with. PR 3c-2's and PR 3c-3's review tables each have a lead-in made from the one main had for all three.
  - One sentence that pointed "above" at what is now another file names it.

**Why.** A ticket had one record under a 150-line cap, and the cap counts lines. On main a8e21dd2 five of the 48 unreleased records were at 148 to 150 lines, each a ticket of several pull requests: SMD-4446's 133,725 bytes with a line of 13,768 characters, SMD-3379's 97,445 bytes, SMD-2298's 55,962, SMD-2435's 53,353 and SMD-4493's 43,326. SMD-2435's reached 150 lines at the third of its five pull requests, at 32,855 bytes. The two after it added 20,498 bytes in two lines fewer, by joining seven lists and cutting the third's review rows from 32 to 16: each an edit of a merged cut's text. Of the 530 numbered records, 12 are over 32,768 bytes and 32 hold a line over 2,000 characters, so the cap had not bounded a record's size for some time. The maintainer chose, on 2026-11-29, a file for each pull request, and no bound on a record's bytes or line length in this change.

**Held.**
- **Check 15's layout probes,** six new: a ticket's fragment with pieces beside it, and one piece of two tickets, pass; 44 names that are no fragment's are strays; a piece's fragment over the cap; fragments titled as another, a ticket's own file and a piece among them, and as a numbered file under either heading; fragments with titles of their own pass.
- **The order,** in check 15, which CI runs: seven lists of names, each handed over out of order and each neighbouring pair asked both ways round. **Four refusals** are compared whole, a stray's, a title shared with a numbered file and with a fragment, and the cap's, and the name's rule in words is compared with its text.
- **Check 16's cases,** seven: the four of this change's first commit, a stray's name quoted as a path, a path two hex digits do not pin, and a path found after 200,000 digits that only open as one, in bounded time. **The landing check's,** six: a piece's fragment, names that only start like one, a fragment's name outside `changes/`, a cut that numbered a piece's fragment, and what the refusal says with a misnamed record and with none.
- **The release step's self-check,** one case: the cut's order by arrival, with a ticket's own file tied with its pieces. No CI job runs this self-check (SMD-4646).
- **91 mutants** of the five scripts, in place, counted by the code each leaves. All 76 that must fail the checker do; seven fail the landing check's cases and five the release step's self-check. Three pass as they should: a control, the machine's alphabet for English's on an English machine, and capitals let into the path rule's first pattern, which `FRAGMENT` then refuses.
- **The release step's reading of a half-finished cut is main's:** the lines are main's, with a sentence beside them and a clause in the refusal. A real `--write` was stopped at each of its steps, on main by a reviewer and on this change's last review commit: each state is refused, but one whose written files' titles were edited since (SMD-4655).
- **A release cut, rehearsed** by a reviewer in a scratch clone, from this change's first commit and from main: the two outcomes differ in SMD-2435's and SMD-4630's records alone, and five changelog entries name SMD-2435 in one version. On this change's last review commit the dry run plans SMD-2435's five at 563 and 596 to 599, and a real `--write` writes 53 files.
- **Work in flight,** on 2026-11-30: this change with main f0c1513f merged in passes the checker, and the nine records that the open pull requests carry pass its rules for a record's name and form.
- **The split, counted.** Every word of the sections main had, and of PR 3c-2's and PR 3c-3's review rows, is in exactly one of the five files. The differences are 40 list markers, the 25 rows' cut prefixes, the capitals and stops of the list restored inside an item, and the one sentence.

**Measured after.** SMD-2435's five files are 60, 46, 75, 44 and 53 lines; the largest is 16,403 bytes. At the next cut `smd-2435.md` keeps its arrival of 2026-11-20, and the four new files are numbered at this change's merge, after the records that merged between.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | two records of a ticket could share a title: green in CI, then two numbered files with one heading | run-it | check 15 refuses a fragment titled as another record |
| 1 | `pr-2` and `pr-02` were two pieces, and both would be numbered | run-it | a key without a number's leading zeros (pass 2 replaced it) |
| 1 | `smd-1301-1302.md`, a name for two tickets, read as piece `1302` of SMD-1301 | cold-read | a piece opens with a letter |
| 1 | the order's cases ran in the release step's self-check, which no CI job runs | cold-read | the comparator's cases are check 15's; the cut's own stay there |
| 1 | 32 of an independent run's 118 mutants stood for want of a case | mutant | names for each part of the pattern, and the cases above |
| 1 | the cap's refusal told an author to shorten the record, the fold this change ends | run-it | it names the piece's file |
| 1 | the split gave PR 3b-2's file a title three passes had found false, missed a list joined inside an item, and called PR 3c-1's dropped review rows "joined" | cold-read | main's corrected words; the list; the table as it merged |
| 2 | pass 1's rules were more than the job needs: a reviewer's prototype with one spelling for a name, a one-line order and no `piece` passed every check with the same plan | run-it | the pattern refuses a leading zero; `secondFragments`, its key and `piece` are gone |
| 2 | the release step missed a half-finished cut whose record's title was corrected since, and called a record titled as a released one a cut that stopped | run-it | the cut read by number (pass 3 put main's reading back) |
| 2 | the title refusal said the index lists both and gave no remedy; the one live case is a released record's own fragment come back from a stale branch | run-it | it says to delete the copy |
| 2 | a landing whose record had a digit-first piece got the landing refusal alone, which did not say what a name must be | run-it | the name's rule in words, once, in both refusals |
| 2 | the path rule gave up after 1,548,288 bytes of one unbroken near-match | run-it | a looser pattern (pass 3 tightened it) |
| 3 | read by number alone, a cut that stopped after `releases.json` was written was refused by a later check's wrong words, and one committed in that state numbered a record twice | run-it | main's reading by title, as it was; the gap main has is SMD-4655 |
| 3 | pass 2's path rule took time that grows with the square of a run of digits, and refused names that are no fragment's | run-it | one repeat, and only what `FRAGMENT` takes |
| 3 | the title refusal told the author of a copy to delete the record already on main, and in a half-finished cut the opposite of the release step | run-it | two refusals: against a numbered file, and between two fragments |
| 3 | single changes to the pattern and the order that passed every case: a zero-led number before more of the name, five parts of the frame, the order's alphabet, a comparison that reads its two names differently | mutant | 44 names, a seventh list, each pair asked both ways |

**Tidied while the files were open,** after the three passes: comments wrapped as their neighbours are; two that said one thing twice or took two readings; a docstring's clause that was not so of two names a zero apart; the rule page's "cut" where it meant a pull request's section; and four sentences of this record made exact.

**Not taken.**
- **Moving a merged cut's measurements and review table to the ticket.** The detail would leave the repository and the numbered record.
- **One file with a larger cap.** The file keeps growing: SMD-4446's would be 133,725 bytes at any line count.
- **A bound on a record's bytes or line length, here** (SMD-4631). Three of the other four full records have open or unpushed pull requests that add to them, and would fail. Nothing yet refuses a list joined into one line.
- **Splitting the other four records.** The page now says a merged fragment is not split. The rule is for the next pull request whose section does not fit.
- **A piece held to the plan's shape,** such as a `pr-` prefix. Plans name their pieces differently.
- **Three long paragraphs** in PR 3c-2's and PR 3c-3's records (1,578, 2,942 and 1,326 characters) stay as written: prose, with no bold-led items.

**What it does not hold.**
- **Each file is its cut's sections as main had them, not as the cut merged.** Later cuts had edited earlier sections, and those edits stay: `smd-2435.md` holds a sentence PR 3c-1 added and lacks a "Next." paragraph PR 3b-2 took out.
- **Any letter-first name is a piece.** A leftover `smd-9-draft.md` is a record to the checker, numbered at the next cut unless its title is another's; and `smd-9-pr-2.md` beside `smd-9-pr2.md` are two records.
- **Two titles that differ after the dash** are two titles, and one line in the index and one file name but for the number.
- **A changelog entry lost from a release** is unseen when its ticket has another there: check 17 pairs a version's tickets as a set (SMD-4645).
- **The release step itself** does not refuse two pending fragments with one title; check 15 does, on every pull request.
- **A merged fragment renamed or split** passes every check and is numbered at the later merge. Nothing checks a piece's opening line.
- **Three pointers at what is now another file** are left as their cuts wrote them: "every list above" in PR 3b-2's record, the script's own phrase; "two more set aside: PR 3b-2's" in PR 3c-2's; "the probe the decision asked for" in PR 3c-3's.

**Follow-ups.** SMD-4631, a bound on a record's size. SMD-4644, a cut on a branch that merged main. SMD-4645, check 17's pairing by count. SMD-4646, the release step's self-check in CI. SMD-4655, a half-finished cut read by two signs. SMD-4656, a merge that writes into a released record.
