# 750. The agent runner's report of how its runs fared — a read-only command gives each run's row and the pilot's summary (SMD-4091)

PR 1 of SMD-4091.

**Why.** The runner opens draft PRs unattended from 2026-12-14. `docs/agent-runner.md`, "The pilot", names what the pilot measures, and nothing read it: how a PR fared was on GitHub, what a run cost was in its record, and a person put the two together by hand. SMD-5147 (the limits) and SMD-5002 (policies widened as runs are measured) wait on those numbers.

**The ticket in three PRs.** This one is the report, read-only. PR 2 has the runner write each run's report beside its record and capture it on stable (step 10's "capture the run's summary"). It first moves the run limits and the option parser out of `live-run.ts`: `report.ts` imports that entry script for them, and in a reviewer's prototype at pass 5 a runner module that imported `report.ts` made a load cycle that stopped `live-run.ts` and `tick.ts` at their start. PR 3 writes into the brief the bar an unattended run must pass.

**What changed.** The runner's README, "The report of the runs", says what each word and number of the report means; this says what was built.

- **`scripts/agent-runner/report.ts`, new.** `reportOf` makes one run's report from its record, what is left beside it, and what GitHub said of its PR; `summaryOf` the summary; `render` the text; `main` the command (`--since <day>`, `--json`, `--no-github`). It writes nothing and takes no lock. It reads no key but the optional read token, and opens no claim token: a token file is told by its name. Each word of a record and each directory's name is shown printable before it is printed, and the report names no path of the Mac's.
- **How a PR fared** is GitHub's state now, and the commits made on it after the commit the runner pushed, merges aside. The share merged unchanged is over the PRs that ended, and is printed as a range when a merged PR's commits could not be read.
- **CI passed first time** is what each workflow's first go at the commit the runner pushed came to: its first run there, at its first attempt, which GitHub is asked for by itself when the run has been re-run. An older run cancelled, left queued, never approved or marked stale is passed over for a newer one. A first go that failed, with CI passing there now, is counted apart. GitHub does not say who cancelled a run, so a cancelled first go is taken as cut short by a later push, in neither count, unless the PR's head has not moved, the run was re-run, or step 0 had recorded CI on the commit; then it counts as failed.
- **A run with no PR** is said by its outcome and by where it stopped, read from the record's own fields and never a note. One with no outcome that started more than 90 minutes ago, short of its publish, says it is taken as dead.
- **Left behind** is a work tree or a kept claim token still there 30 minutes after a run's work ended, and a claim whose token was lost.
- **`scripts/agent-runner/github.ts`.** `prReads` gains two reads step 0 never makes: `ciFirst`, each workflow's first go at a commit and whether CI passes there now, and `commits`, a PR's commits, each by its id and how many parents it has, up to the 250 GitHub lists. Step 0's own read of CI answers what it did before.
- **`scripts/agent-runner/run.ts`, `record.ts`.** A run keeps three things more in its record: `review` (how the first report read, the findings, those fixed, those new, everything listed open, the resume), `checks` (the worker's checks by how they ended, every one, past the 50 the PR lists) and `workEndedAt`, null from the record's start until its work ends. A published record's `endedAt` is its PR's end, and a record step 0 settled has that tick's time, so a run's time is read from `workEndedAt`. All three are counts, a time and the runner's own words: a finding's text and a command stay out of the record.
- **CI and ci-parity** run `report-check.ts`. `docs/agent-runner.md`, "The pilot", says how each measure is read.

**Narrowed from the ticket, each said on the summary's last line.**

- **Tokens are not reported, and turns are not summed.** A record keeps each session's cost and turns, and no tokens: `session.ts` reads none from a session's result. Each session's output is kept whole beside the record (`record/stream-<role>.jsonl`), so PR 2 can look for tokens there with no change to `session.ts`; whether a result carries any is not checked. Whether a resumed session reports tokens or turns cumulatively, as it does its cost, is not measured, so neither is added up.
- **A touch of stable or the canary is not read.** The sessions have no network, and no record could show one.
- **A push of anything but an `agent/` branch is not read.** The runner refuses one before it pushes, and a record names only the branch it made, so a rule read from the record could never fire. Pass 2 took that rule out.

**What this does not hold.**

- **Who cancelled a run.** A job at its time limit that a fix was pushed over, never re-run, before a tick had read CI, reads as cut short and leaves the share. A first-attempt run cancelled with a newer run of its workflow after it on the same commit is passed over as superseded, whoever cancelled it; none of the repository's 5,970 runs was a time limit of that shape.
- **Whether a run with no outcome is dead.** Past 90 minutes it is taken as dead by the clock alone, and its trees are listed with a caution: a Mac that slept through a run could have it still going.
- **Records made before the install is moved** have no review or check counts, and their rows show `–`. Such a record has a time only when it has no PR, was not found dead, and its end is within 90 minutes of its start; one step 0 settled within that reads up to a tick long.
- **A merge that carries a person's edit** is read as a merge, so its PR as unchanged. Which order GitHub lists a PR's commits in, when a side branch is merged into it, is not measured.
- **A run handed back at the gate, not asked to publish,** has no PR in its record. What a person then did with its branch is not read, though the run's cost is in the total (SMD-5253).
- **What an operator still works out by hand** from the records is listed in SMD-5253 for the maintainer to choose from; cost by role against the limits and a day's spend as the gates count it are on the list.
- **A report pasted outside a code block.** Its words are printable, not inert: a workflow's name or GitHub's own words can hold a mention, an issue number or a link. The README says to paste it in a code block.
- **A read token GitHub sends back in pieces.** It is taken out of GitHub's words whole, and in base64; one split by a space or encoded another way is not.
- **CI now, where a workflow's newest run on the commit awaits an approval never given:** it reads as not passing, so a first go that failed and was re-run to a pass reads `failed`. Step 0 reads it the same way (SMD-5261).
- **`report.ts` run as a command** is held by no automated run: CI runs `report-check.ts`, which drives `main` with its own directories.
- **A `record.json` that is a named pipe** would hang the report, as it would step 0 (SMD-5238).

**Held.** `report-check.ts`, 266 rows, over one run's report, the summary, the text, and the command end to end on a temp state and a stand-in GitHub. `github-check.ts` gains 54 rows for the two reads (302), `run-check.ts` 13 for the record's fields (675, with main's since).

**Measured.**

- **On the maintainer's own run records,** 2026-12-13, the report run by the maintainer, twice, at pass 1: 10 runs on 8 tickets since 2026-11-13, one of which opened a PR. The first of the two found pass 1's four findings; the second showed them mended. The report was run again on 2026-12-14 on the code as pass 4 left it: the same ten runs, the one PR merged after one commit of a person's with CI passed at its first go, the nine others counted by where they stopped, and nothing left behind.
- **Records as the runner's own code writes them,** at pass 2, by a reviewer: 3,812 records dumped at each write of the run, live and reconcile self-checks, each through the report. None threw. 2,000 runs read in 139 ms.
- **GitHub's own history of this repository,** at pass 4, by a reviewer: 5,970 runs. 135 had been re-run, their first attempt 122 failures, 9 passes and 4 cancelled; all 4 had hit a job's time limit. Of 48 cancelled runs never re-run, 45 had been superseded by a newer run. The runs on 311 of its commits, replayed through `ciFirst` as pass 3 left it, gave pass 4's first three findings. At pass 5 a reviewer replayed all 3,817 of its commits. Step 0's read of CI is the same before and after this change on every one. Of the 1,072 commits a PR was opened at, 966 of 1,061 (91%) passed first time; without the first-attempt read that would print 94%. Step 0's own word, modelled at quarter-hour ticks, says the opposite of the first attempts on 26 of them and has no word on 117.
- **Simpler shapes,** at pass 5, by a reviewer who built three as patches. Showing a cancelled first go as `cancelled`, with no rule for who cancelled it, changes the word on 5 of the 3,817 commits and on none of the 1,072; the rule is kept, since the saved jobs show it right on four of the five. The stop after three failed reads and the minute's slack are kept too. The reviewer's verdict: no reshape.
- **Mutants,** in private clones, one place changed in each. The author's 193 on the code as it is, after the tidy: 191 fail a self-check and two pass as predicted (the 8 of `run.ts` run again once main was merged in; the rest before that, on files main did not change). Four reviewers' and a tidy reader's own 726, over five earlier heads: the 140 that left a difference no row noticed became rows, and none was run again on the code as it now is.

**Tidied while the files were open.** After the five passes, three readers tidied by slice: 58 items, comments and wording only. Each source file transpiles to the same text as before, comments dropped, and the pages keep every code span, number, ticket id, date, quoted word and table row.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | A record from November that step 0 settled in December was timed to its settling: 36,654 minutes, which also made the summary's total | run-it | An old record's `endedAt` is its time only for a run with no PR, not found dead, within 90 minutes of its start |
| 1 | A run whose sessions reported no cost read "at least $0.00" | run-it | It reads "not reported" |
| 1 | A run that passed its gate and was not asked to publish said "at step gate", as if it had stopped there | run-it | Such a run says nowhere |
| 1 | `report.ts` held the quoted word `changes` in a type, which check 53 reads as the `changes/` directory; the build's own checker run read no untracked file, so it passed | automated | The three fields have a named type |
| 2 | A CI that failed and then passed on a re-run counted as passed first time: the read took each workflow's newest run at its latest attempt. With GitHub read the share was 100%, with the record alone 0% | run-it | `passed on a re-run`, in the base and not the count; passes 3 and 4 changed how it is read |
| 2 | A run cancelled with nothing pushed after it, as a job at its time limit is, read `cut short` and left the share, where step 0 says it failed | run-it | Cut short only when the PR's head has moved on |
| 2 | The merged-unchanged share counted a merged PR whose commits could not be read as not unchanged | run-it | Left out of the base; pass 3 found that biased too, and prints a range |
| 2 | A failing run read while it ended showed two rules broken that were not: its outcome is written before its trees are deleted and its claim released | run-it | A run has 30 minutes from its work's end |
| 2 | The rule for a branch outside `agent/` could not fire on a record the runner writes | cold-read | Taken out, and said under what is not read |
| 2 | A record's branch reached the terminal raw through GitHub's refusal, a directory's name raw through two notes, and a review's words raw in `--json` | run-it | Each shown; such a branch is sent nowhere; a review's words are held to those the runner writes |
| 2 | An Actions API that hung cost 20 s for each PR run with no stop: only an unread PR counted toward it | run-it | Any failed read of a run's counts |
| 2 | Step 0's tick was given as a run's time for two kinds of settling, at any record's age | run-it | A record starts with `workEndedAt` null, and one still null has no time |
| 2 | A run found dead after its gate passed read as one simply not asked to publish | run-it | "found dead" comes before every other word |
| 2 | One list of 100,000 names in one record made every row 2 MB wide | run-it | A list is read to its first thirty |
| 2 | "Token is still kept" was said where the token's path could not be looked at | run-it | Said as unread, not as left behind |
| 2 | A record naming another run was charged that run's directory's trees | run-it | A run is its directory |
| 2 | The span's days were UTC where `--since` counts Central, and a record whose start is null was dropped by `--since` unnamed | run-it | Central; named as undated |
| 2 | Turns were summed, though whether a resumed session's count is its own alone is not measured | cold-read | Not summed |
| 2 | 92 of a reviewer's 418 mutants left a difference no row noticed: the summary's fixtures had equal counts, half a row's cells were never rendered, and the refusal helper could not fail on a wrong exit code | mutant | Rows for them, and the helper mended |
| 3 | Pass 2's reading of CI was wrong at two more seams: a first-go pass whose re-run failed read `failed`, and a re-run of a passing run read `passed on a re-run` | run-it | The reading replaced: `ciFirst` asks GitHub what each workflow's first attempt came to |
| 3 | Pass 2's base for the merged-unchanged share was biased low: 33% where the truth was 60%, and 0% by construction with GitHub not read | walkthrough | The range the share lies in |
| 3 | CI by the record's word was in the same share as CI read from GitHub, a different measure | walkthrough | Counted beside the share, not in it |
| 3 | A run dead for five days and never settled printed exactly as one at work, with nothing left behind | walkthrough | Past 90 minutes it says so, and its trees are listed |
| 3 | "$41.02 for each merged PR" read as what a merged PR costs, on a day when the one merged run had cost $4.97 | walkthrough | "for each PR merged so far (every run's cost over them; N still open)" |
| 3 | The summary could not tell a failed gate from a reboot or a bound: all were "work failure" | walkthrough | The runs with no PR are counted by where they stopped |
| 3 | "8 of 9 passed" under checks looked like a failing check on a merged PR: a check is every `bun` call the worker made | walkthrough | "9 run, 1 not passed", and said under the table |
| 3 | What was left behind had no path and no next step, and a lost token read as something to do | walkthrough | The run's directory, the token's file, "nothing to do now", and the README says what to do |
| 3 | The table was 238 to 250 characters wide once a run failed its gate, and a PR's cell with no `+N` meant a rewritten history or unread commits alike | walkthrough | Where a run stopped is the last column; `rewritten`, `+?` |
| 3 | The count of the files CI's checks load was cut at 30 with the names | run-it | A count is of the whole list |
| 3 | Three runs GitHub was never asked about stopped the reads, and the note said reads had failed | run-it | A run not asked about neither counts nor breaks the row |
| 3 | Inside a run's 30 minutes the summary said "nothing the records show" with trees on disk, and an end ahead of the clock hid them for good | run-it | Counted as not judged yet; an end ahead of the clock is long over |
| 3 | A start of "12" read as a time and would set the span | run-it | A time is one the runner writes |
| 4 | Pass 3's rule for a cancelled first go read `cut short` on two real commits where a job had hit its time limit and been re-run to a pass, and pass 2's reading had been right: step 0's word, which the rule leaned on, is seldom there | run-it | Three things show no push cancelled it: the head unmoved, the run re-run, any word of step 0's. Taken from GitHub's history of 5,970 runs |
| 4 | A run a person dispatched on the commit before the PR's own was taken as the workflow's first go, on a real commit | run-it | Passed over where the workflow also ran by itself |
| 4 | A run GitHub had left queued for a week made its commit read `unfinished` for good, and hid a failed first go beside it | run-it | An older run that never ran is passed over for a newer one, and a failed first go comes before `unfinished` |
| 4 | A run called dead by the clock alone had its trees listed for deleting; a Mac that slept through it could have it still going | cold-read | The line and the README say to see that no tick is running first |
| 4 | A record's step could write words of its own into the summary's count of where runs stopped | run-it | A step is one of the runner's own, or is not said |
| 4 | 199 of 200 printed as 100%; a clock stepped back a second as a run ended listed its trees; another run's first attempt was accepted for this one's | run-it | Never 100 short of all; a minute's slack; tied to the run's id |
| 4 | 29 of a reviewer's 197 mutants left a difference no row noticed | mutant | Rows for them |
| 5 | A read token that could not be read put the runner directory's path, the Mac's user name in it, into the report, as text and as JSON | run-it | The file is said by its name |
| 5 | With no read token and GitHub's limit spent, GitHub's own words were printed for three runs, and they name the address asked from | run-it | A spent limit is said in the runner's words |
| 5 | A read token in GitHub's answer was cut before it was masked: 38 of its 40 characters printed in a workflow's name, 39 in a PR's state | run-it | Scrubbed before the cut, at all three places |
| 5 | An older run still going was passed over for a newer one, and the newer one's pass read as the first go: pass 4's rule took "not finished" for "never ran" | run-it | Only a run cancelled, left queued, never approved or stale is passed over |
| 5 | A record's PR number that is none (1.5, -7) was sent to GitHub in a request, and a refusal quoted an option's control characters raw | run-it | Asked in no request and said as unread; a refusal is shown printable |
| 5 | A second caller, built as a prototype of PR 2, had to rename a record itself before `besideOf` looked in the right directory, and a kept `--json` copy carried no time | run-it | `readRun` reads a run by its directory; `--json` has `madeAt` |
| 5 | 4 of a reviewer's 47 mutants left a difference no row noticed, and one row said ten minutes where it tested ten hours | mutant | Rows for them; the row tests both |
| tidy | Four rows a mutant got past (a ticket's cost and time over two runs, a run at work said to be settling, the far end of the span, the cost of a session that never ended), and no row held that a path that can't be looked at counts as there | mutant | A row or a clause for each |
| tidy | Ten row names said other than their rows assert: "the rules broken" for what is left behind, "one request" beside two, "no whole number above zero" over a fixture with one | cold-read | Renamed, and one fixture given the re-run its name speaks of |
| tidy | The README said a queued run reads `unfinished` for good, where one with a newer run after it is passed over; that a failed read of CI is `unread`, where the record's word stands in; that every exit of 1 or 2 names a directory; and it never named `never settled`, which the summary prints | cold-read | Said as the code has it |
