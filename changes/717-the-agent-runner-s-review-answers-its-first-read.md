# 717. The agent runner's review answers its first read in a form the runner can tell from prose — a clean review's bullets are no longer findings that resume the worker (SMD-5130)

**What changed.** The review's first read now gets an answer code, made by the runner once the worker has ended (`answerCode`), as its second read already did (SMD-4573). Its brief (`buildReviewBrief`) asks for one line per finding, `<code> finding: what is wrong, and where`, or the one line `<code> no findings`, and says that what was checked and found sound is no finding. `parseFindings` reads only lines starting with the code, after markup alone and a colon after the code, with the second read's own scanner, and answers one of three:
- **findings**, when any finding line has text; a "no findings" line beside them is kept as a note, and no finding is dropped on its word;
- **none**, when a "no findings" line stands alone;
- **unparsed**, when there is neither.

An unparsed report gives no findings and resumes nothing. The record says so, its text is listed open, and the PR body says in the runner's own words that the runner couldn't read the review (`reviewUnread`, publish.ts `unreadReviewLine`): an empty report lists nothing, and the scan or the body's cap can withhold the listed text. Beside findings or "no findings", a line that starts with the code but is in neither form is listed open too, and resumes nothing. Every other line of a report, a summary or a list of what was checked, is ignored.

**Why.** The pilot's first two unattended runs each answered their review in prose: a one-line verdict ("I found no defects", "I found nothing blocking") over bullets of what was checked. `parseFindings` took every line as a finding, so the runs recorded 11 and 7 findings. Each resumed its worker for $0.60 and $0.21, and each second read answered all but one line "not a finding". A published run would have listed those lines as open findings on its PR.

**Held.**
- `run-check.ts`:
  - `parseFindings`' rows: a clean report in the new form is none, its markup aside; three finding lines are three.
  - Both pilot runs' reports, verbatim from their run records (their non-blank lines the 11 and 7 they were read as), are unparsed.
  - A free-text "no issues", an empty report, and a finding line with no text are unparsed.
  - A finding beside "no findings" is taken. "no findings" with words after it is no such line.
  - Lines without the code at their start count for nothing: after text, inside a word, in another case, with another code.
  - Lines in a quote, a list, a fence or backticks count; markup inside a finding's text stays; a colon after the code is taken; a table cell's closing bar is dropped.
  - A coded line in neither form beside findings or "no findings" is kept as unread.
- A run's rows:
  - SMD-3330's pilot report, verbatim, resumes nothing: one worker session, one review read. Its text is listed open, whole, the record says it was unparsed, and the PR is told.
  - An empty report resumes nothing, the record says it was empty and claims nothing listed, and the PR is told.
  - A clean report beside summary lines resumes nothing and leaves nothing open.
  - Three finding lines among other lines resume the worker for three; a "no findings" beside a finding is noted and the finding resumes the worker; a coded line in neither form is listed open and resumes nothing.
  - Each run's first read gets a code of its own, and the second read another.
- The scenario harness now gives each case's report in the new form (`firstReport`), so the 78 existing scenarios keep their meaning.
- `bundle-check.ts`: the review brief asks for both line forms, under its code. `publish-check.ts`: the PR body's line for an empty and an unparsed report, which stays when the scan withholds the listed text.
- Eighteen mutants, one per piece, each fail a row: the original eleven, and review pass 1's seven (the colon, the table bar, unread lines kept and listed, the empty report's note, the PR told, and the PR body's line).

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A review the runner couldn't read reached the PR only as listed model text, which the scan or the cap can withhold, and an empty report left no trace while the record said its text was listed | cold-read | `reviewUnread`, `unreadReviewLine`; the empty report's own note |
| 1 | A coded line in neither form (`<code>: finding: …`) beside findings was dropped, reaching neither the resume nor the PR | cold-read, run-it | a colon after the code is taken; other coded lines listed open as `unread` |

**Tidied while the files were open.** After a second, self-run review pass found nothing to change, two comments written before review pass 1 now say what it added (`ReviewReading`'s docblock and the open findings' list name the coded lines kept as `unread`), and one comment's grammar is mended. Comments only: every runner self-check and the checker pass, and each mutant's anchor still matches once.

**Not taken.** The live Verify item, a real run whose review finds nothing resuming no worker, waits for the next unattended run after this is installed. None of the six files the probe stamp hashes changed, so moving the install needs no new sweep.
