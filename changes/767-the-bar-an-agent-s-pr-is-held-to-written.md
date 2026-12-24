# 767. The bar an agent's PR is held to, written into the runner's brief — the worker is told what the review, the gate and CI do with its branch, and how the gate reads its report (SMD-4091)

PR 3 of SMD-4091.

**Why.** The ticket's first Verify item is "The bar is written in the runner's brief". Before this the brief asked for parts of it in separate lines (run the checks the sandbox can, report how each Verify item was checked) and named the gate once, in the rule on the Mac's paths. It never said that a review reads the diff, that the gate reads the report, or how. `gate.ts` `mentionsVerify` counts a Verify item as answered when the report holds two in five of the item's words of four characters or more, anywhere in it. A report that answers an item by its number, or in other words, can hold too few, and the gate then fails the run. When a resume is taken, its report is the one gated and published, and the resume's brief asked only for "how each Verify item now stands". SMD-4082's run of 2026-12-14 ended at the gate on that check alone; its record was not read for this change, so what its report said is not known here.

**What changed.**

- **`scripts/agent-runner/brief.ts`, `barSection`.** The bar's five parts, each in the worker's terms, under "# The bar your work must pass", which takes the place of "Before you stop":
  - its own checks, that section's one line;
  - one review, one resume at most, and what the review does not then read as fixed left open for the maintainer;
  - the runner's gate: it reads the branch and the report as data, and a failure publishes nothing. Among what it fails, the part names a commit message outside the grammar or a subject that doesn't name the ticket, a Verify item left unanswered, and whatever its secret scan flags, in a commit or the report. It says the scan is wide (it can flag a fixture's default password, and a line that only gives a password a type or passes it on), that a worker whose work needs a line of that kind stops by the way out, and that none goes in the report. The way out names that reason;
  - CI on the draft PR: past the worker's own checks, CI's checks are CI's to run, and the worker never sees the result;
  - each Verify item quoted in the report, with how it was checked or why it couldn't be; an item only CI or a live run can show is said so, and is no reason for the way out.
- **The gate part is no list of the gate's checks.** `docs/agent-runner.md`, "The gate", is that.
- **The resume's brief** asks for a report whole in itself, each Verify item quoted again: when its changes are taken, that report takes the first one's place at the gate and on the PR.
- **`docs/agent-runner.md`** gains "The bar": the five parts, what holds each, and what does not. "The gate" states the Verify reader's rule whole, and its clause on refused file types now says what `REFUSED_EXT` holds.
- **The gate, the review and CI are unchanged.** This writes down what they already do.

**Decided by the maintainer, 2026-12-14,** each asked in a dialog during a review pass.

- Asked: "In the agent runner's worker brief (SMD-4091 PR 3), the new section on the bar names three checks that CI runs on the draft PR: the consistency checker, the landing check and commitlint. Two review passes each faulted that sentence because it does not say whether the worker should run them itself. What should the brief tell the worker?" Choices: "They are CI's (Recommended)", "Try the two scripts", "Leave it unsaid". Chosen: "They are CI's (Recommended)".
- Asked: "The agent runner's gate fails any commit or report its secret scan flags, and the scan is wide: it flags a fixture's default database password, and even ordinary code that only names a password (`password: string;` is flagged; 294 tracked lines are). SMD-5314 is filed to give the gate an allowance, but until then a ticket whose work needs such a line cannot pass. In a rehearsal a worker given such a ticket stopped by the way out on its own. What should the worker's brief (SMD-4091 PR 3) tell the worker to do when its work needs a line the scan flags?" Choices: "Stop and say why (Recommended)", "Warn only", "Do the work anyway". Chosen: "Stop and say why (Recommended)". The question's 294 is every tracked line the scan flags as a password assignment, fixtures' lines among them, not ordinary code alone.

**Held.**

- **`brief-check.ts`** (74 rows, 14 new): the section word for word, from its heading to the next, in five briefs, and in a sixth with work next door, whose headings are ten; each brief's nine headings in their order, each once, which holds the bar's place and that "Before you stop" is gone; each brief's done condition as a whole section, the resume's for one, two and three findings under its five headings; that the way out names the scan. Four rows run reports through the gate's own work check: one quoting each of three Verify items answers each; one answering them by number answers none; a paraphrase that keeps none of an item's words is unanswered; an item quoted with the reason it couldn't be checked is answered. Three rows run the scanner the gate is wired to: it flags four lines of the kinds the bar names and one report sentence, passes a sentence that only speaks of a password and one of what was run, and flags no line of the runner's own in eight briefs built from a clean ticket. One row holds the rows' own reading of a section.
- **`gate-check.ts`** (172 rows, 7 new) holds the reader's rule as the docs now state it: the share and its rounding at five, ten, three and twenty words, what a word is made of, case, a word found inside another, an item with no word. It also holds that an item left unanswered fails at each of six places, and that of three commits whichever one's subject names no ticket fails the branch, `[core]` or not, whatever its body says.
- **`run-check.ts`** (679 rows, 4 new; 712 with main's since): after a taken resume the gate reads the resumed report, either way round; an empty one leaves the first; one of white space alone is read, and fails.
- **Mutants.** Eighty-three, in a private clone, run on the files as they are after the tidy: of `brief.ts` (39), of the rows' own reading of a section in `brief-check.ts` (3), of `gate.ts` against the brief's rows (2) and the gate's (35), and of `run.ts` (4); 78 fail the self-check named for them. The five that pass were each predicted. One adds a line under the way out that contradicts the bar. One takes the share's least of one off, which leaves the reader as it was. Three lower the share to 0.36, 0.38 and 0.39: the rows hold it at three, five, ten and twenty words, where those give the same count as two in five. A word-for-word row fails any change to its text, so the brief's text mutants show the row is there, not that the text is true.

**Rehearsed, not run live.** Fresh agents were given the brief as their whole task on toy repositories, after passes 2, 3 and 4, the last on the final text. They are not the runner's worker, nor under its model's settings or sandbox. On three plain tickets (one about the rules for a new password, one with eight Verify items) each report quoted every Verify item whole: the gate's work check passed each report, and its scan passed each report and each commit's added lines. Each said, of an item only a release can show, that it could not check it, and none stopped. One, resumed with two findings, opened its second report with what the branch changes. On two tickets the gate cannot pass, one whose Verify item holds the suites' default-password URL and one whose work is a typed password field, each worker stopped by the way out before writing code, citing the brief once it said to. Neither would get round the scan: one would not build the URL in code, the other would not rename the field.

**What this does not hold.**

- **Whether the runner's worker follows it.** No live run was made. The first sight of it is the first run after the runner's install is moved; `brief.ts` is not one of the six probed files, so the move needs no probe sweep.
- **That the bar's sentences are true.** The rows hold the text as reviewed; but for the rows on the report and the scanner, they do not hold the gate, the review or CI to it. Nothing holds the rest of a brief not to contradict the bar: a line added under the way out saying the report need not quote passes every row. The docs' five parts and the brief's agree by review.
- **A Verify item that holds a secret-shaped string.** With the item quoted whole, the report fails the scan; with the string left out, a key with dashes or dots still counts as several of the item's words, and the report can hold too few. The brief gives no way through for it; the rehearsal's worker took the way out. SMD-5314 has the gate's side.
- **A word an item writes twice.** The reader counts it twice, as the docs now say; no row tells that from counting it once.
- **Ordinary lines the scan flags.** A ticket whose work needs one is handed back, the worker stopping as the brief asks, until the gate has an allowance (SMD-5314, which has the counts). The brief says the scan "can flag" such lines, since which it flags turns on the length of what follows the word: a worker cannot tell, and may stop for a line the gate would have passed.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The section's first sentence said the work reaches a draft PR "only past these five"; CI runs on the PR, and a run whose review didn't finish still publishes | cold-read | It says what the work is held to; the docs say which parts come before the PR |
| 1 | The gate part listed by hand some of the gate's 25 checks: three a worker can't cause, seven it can left out, the 1 MB rule misstated | run-it | The list is gone |
| 1 | "Name each item in its own words" reads as "paraphrase it", which the gate reads as unanswered | run-it | "Quote each"; a row holds the paraphrase |
| 1 | "Answered by its number … fails the gate" was false of a report whose summary holds the item's words | walkthrough | "Can read as unanswered"; the docs state the reader's rule whole |
| 1 | The resume's line said its report replaces the first; so only when the resume is taken | cold-read | The line carries the condition |
| 1 | 28 of a reviewer's 28 mutants passed the new rows, sentences turned round among them; 8 of 10 changes to the gate's reader passed `gate-check.ts` too | mutant | The section is held word for word; rows on the reader |
| 1 | The bar's first part repeated "Before you stop" | walkthrough | The section takes its place |
| 2 | Pass 1's "leave a key out of the quote" fails for a key with dashes or dots, whose pieces count as the item's words | run-it | The sentence is gone; said above as not held |
| 2 | "A key or token-like string" understated the scan, which flags the repository's own fixture style | run-it | The part said what the scan flags, a fixture's default too (reworded again at pass 3) |
| 2 | "Or why you couldn't" pulled against the way out's "needs … a service you don't have" for an item only a live run can show | walkthrough | The last part says such an item is no reason to stop (reworded at pass 3) |
| 2 | Pass 1's pointer to the docs' section on the gate cost a worker a 162 KB file, or a search and a ranged read, for rules it rarely meets; the section misstated the refused file types | walkthrough | The pointer is gone; the docs' clause is put right |
| 2 | "The rules above" named a rule the brief gives only of `[core]` subjects | cold-read | Said outright; a row holds it |
| 2 | The CI part didn't say whose its checks are to run | walkthrough | The maintainer's first choice, above |
| 2 | On a taken resume the PR shows the resume's report alone, which its brief asked to be about the findings | walkthrough | The resume's brief asks for a report whole in itself |
| 2 | The reader's rows held less than their titles: a share of 0.3, rounding to the nearest, and words without digits or underscores each passed | mutant | Cases at ten and three words, and for a digit, an underscore, a dot and a dash |
| 2 | The brief's rows built one brief: the bar gone for a ticket with no Verify items, and a report line moved or doubled, each passed | mutant | Several tickets' briefs; both done conditions held as blocks |
| 2 | In the docs, findings "listed open", the report "shown" and "each Verify item" were each too strong | cold-read | Each bounded: a flagged text is withheld, and the items are the bullets the runner read |
| 3 | Pass 2 described the scan by kinds of secret. It flags a line that only gives a password a type, and passes kinds the sentence named | run-it | The part says the scan is wide and what to do: the maintainer's second choice |
| 3 | "Those are CI's to run" could take in the worker's own checks, and commitlint is the gate's too | cold-read | "Past your own checks"; commitlint is in the gate part |
| 3 | "No reason to stop" and the way out's "a service you don't have" did not name each other | cold-read | The last part says what the way out is for |
| 3 | A gate given the first report after a taken resume passed all of `run-check.ts` | mutant | Three rows |
| 3 | A gate that read the last Verify item alone, or held `[core]` subjects alone, passed pass 2's rows; a heading found anywhere in a line let a second "Done condition" pass | mutant | The unanswered item second and fifth of five; a middle commit not `[core]`; a heading is one whole line, standing once |
| 3 | The `BAR` constant had no reader but `barSection` and one row beside the word-for-word row | run-it | The lines are `barSection`'s own |
| 4 | Pass 3 put an example of a flagged line in the brief: a report that echoes it fails the gate | run-it | No brief holds one, and a row scans every brief |
| 4 | Pass 3's "it flags" was wider than the scan, which passes such a line when what follows the word is short | run-it | "It can flag"; the cost is said above |
| 4 | Pass 3's rows dropped what pass 2's held: a gate that skipped the newest or the oldest commit's subject, or one Verify item, passed | mutant | The unnamed commit at each of three places; the unanswered item at each of six |
| 4 | "Word for word" ran to the first blank line, and the bar's place was read in one brief of five | mutant | A section runs to the next heading; each brief's headings are held in order |
| 4 | The way out's list did not name the reason the gate part sends a worker to it; the docs' clause on a resumed report of white space had no row | cold-read | It names it; a row |
| tidy | A row about lines the scan flags held one as a literal, and its title and the record said "no brief" of eight briefs built from one clean ticket | cold-read | The line is built; the title and the record say what the eight are |
| tidy | No row built a brief with work next door, which has ten headings | cold-read | A row |
| tidy | Three sentences wider than what they tell: CI "alone runs the branch's code", a ticket "handed back by the brief", and a clause on two rehearsal workers that fits one | cold-read | Each narrowed |

**Tidied while the files were open.** One reader, in a clone of its own, read the lines this change wrote and gave seventeen wordings: three in comments (`brief.ts`, `gate-check.ts`), three in `docs/agent-runner.md` and eleven in this record. No code changed: the two code files transpile to the same text as before. The prose keeps its code spans, numbers, ticket ids, dates, quoted spans, bold leads and table rows.

**Not taken.**

- **The changes fragment as a part of the bar.** SMD-5295 has the brief and the gate ask for one.
- **Each whole brief held word for word.** A reviewer's prototype of it failed more of that reviewer's mutants of the brief than this change did at the time (by its count, 20 of 22 against 11). It makes every sentence of either brief a two-place edit and holds sentences this change did not write: a follow-up if the maintainer wants it.
- **A stricter or looser `mentionsVerify`,** or a gate that lets the repository's own strings by: the bar says what the gate does today.
- **The session's limits** (30 minutes, 200 turns, the budget), which the brief says nowhere: no part of the bar, and SMD-5313 has them.

**Follow-ups.** SMD-5313 (the worker is never told its limits); SMD-5314 (the gate's scan fails ordinary lines and the repository's own fixture style).

**The ticket's other PRs.** PR 1's record is the report of the runs. PR 2 (the runner writing each run's report beside its record) is not started; the capture on stable was split out as SMD-5297.
