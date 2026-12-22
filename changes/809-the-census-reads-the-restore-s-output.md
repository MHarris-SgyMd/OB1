# 809. The census reads the restore's output, for the ticket's first Verify item: PR 2 (SMD-5217)

**What changed.**
- **The restore's text, per summary.** Claude Code keeps a SessionStart hook's stdout as an `attachment` entry (`hookName` `SessionStart:compact`), written a few lines after the compaction's summary and stamped after it. This order was seen in two real transcripts. `restoreTextOf` reads that entry when its text opens with the restore's header. `readTranscript` keeps the first such entry after each summary, before the next, stamped at or after the summary. It also notes the restore hook's output with no restore in it, and its output stamped before the summary; the hook is known by its command (`--restore`) or its header.
- **`readRestore`** reads that text into five parts:
  - the tickets under "Live claims another worktree or holder has";
  - every ticket listed anywhere, including the "No … claim on: …" lines;
  - each of the session's own repository's PRs as printed (a bare `PR N`; a draft counts as open; closed unmerged as closed), and which it lists in any state;
  - whether a foreign ticket could be missing for a cut: of the foreign group, of the text anywhere (its cut can drop the brain's notice that its live list was cut short), of the brain's live list, or of a "No … claim on: …" line;
  - whether it shows any claim line at all: a brain the restore could not read prints none.
- **Measure 6** covers the summaries written at or after `--restores-since`:
  - those with a restore after them, and those without, three ways: the restore hook did not run, it ran and printed no restore, or its output is stamped before the summary;
  - of measure 3's foreign tickets: marked, listed in another group, reached only through named PRs the restore did not list, missing where a cut could hide it, missing from a restore with no claim line at all, or missing;
  - of measure 1's PRs stale at restore (T_o from any entry naming it): given their state at T_r, given another state, or not listed.

  Measures 3 and 6 share one definition of a foreign ticket, factored out of measure 3 unchanged. A summary read in two transcripts counts once, as the copy with its restore after it.
- **The report** prints measure 6 last, and its JSON carries it as `restore`. The evals README documents the measure and the flag.
- **Tests:** the census's self-check has 21 new rows, 143 in all. They cover:
  - which attachment is a restore, and that a summary keeps its first;
  - the restore hook printing no restore, another hook's empty output, a restore stamped before its summary, both after one summary, and a summary read twice;
  - reading a restore's groups, PR states and cuts, and a cut that hides no foreign ticket;
  - measure 6's counts on the self-check's own transcript with a restore added: its foreign ticket marked, and of its three stale PRs one current, one given another state and one not listed;
  - `--restores-since`;
  - a foreign ticket listed as unclaimed, one cut, one reached only through a PR the restore did or did not list, and one missing from a restore with no claim line;
  - measure 6's report, each count a value of its own and in its place.

  Each of 40 mutants is killed.

**Why.** SMD-5217's first Verify item asks the census, rerun on transcripts written after the restore ships, whether the restore marked each foreign ticket and gave each stale PR its current state. The census measured both exposures, but never read what the restore printed.

**Measured after.** A first run on 2026-12-16 at 19:08Z, a few hours after the hook was installed (`--restores-since 2026-12-16T15:33:00Z`), found 3 summaries since then. All 3 had the restore after them: 1 foreign ticket, marked, and no stale PR. That is too few to settle the Verify, which waits for days of compactions under the hook. Reruns after review passes 2 to 4, on the same dumps cut at 19:07:40Z, gave the same counts.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | A SessionStart(compact) hook that ran and printed nothing was counted as a session without the hook | cold-read | Such output with no restore in it is counted apart, as `silent` |
| 1 | Another repository's `PR N` line could set this repository's PR N's state | cold-read | Only a bare `PR N` line is read |
| 1 | A cut of any group, even one after the foreign group, counted a missing foreign ticket as cut; the brain's live list cut short, and a cut "No … claim on: …" line, were not seen | cold-read | One `foreignCut`, set only by a cut that can hide a foreign ticket |
| 1 | With several brains, a text cut after one brain's foreign group can hide the next brain's | walkthrough | Every text cut counts once a heading carries a brain tag |
| 1 | Another hook's output quoting a restore was read as one | cold-read | The text must open with the restore's header, from a SessionStart(compact) hook |
| 1 | A restore stamped before the summary it follows was taken as its restore | cold-read | Taken only when stamped at or after the summary; one before it is counted apart, as `misplaced` |
| 1 | A summary read in two transcripts was counted as its first copy, even when only the other had the restore after it | cold-read | The copy with the restore is kept |
| 2 | Any SessionStart hook's output on compact, a plugin's empty one included, read as the restore hook having run and said nothing; Claude Code writes an empty hook's output as an attachment too (44 such in the project's transcripts) | run-it | The restore hook is known by its command (`--restore`) or its header |
| 2 | A foreign ticket the summary reached only through a named PR's branch counted as missing when the restore never looked that PR up: it reads the branches of the six latest named PRs, with no line for the rest | cold-read | Counted apart, as reached only through a PR the restore did not look up |
| 2 | The record said 25 mutants were killed; 23 ran against the final code, four of the first ten anchored on lines pass 1 rewrote | cold-read | Recounted after re-anchoring: 31 run, all killed |
| 3 | A foreign ticket missing because the restore could not read the brain counted as one it left out: the restore skips an unread brain with no line, its log saying why | cold-read | A restore with no claim line at all is counted apart, as its brain not read |
| 3 | The report's test checked measures 1 and 5 only: a count printed in the wrong place in measure 6 passed | cold-read | A row renders measure 6 and checks each count in its place |
| 4 | That row gave six pairs of counts one value, so a count printed in another's place still passed (three such mutants survived); and no row had a misplaced restore and the hook's own output after one summary | mutant | Every count a value of its own; a row with both, counted as silent |
| 4 | A text cut after the foreign group counted no foreign ticket as cut, but the budget cuts from the end and drops a brain's last line first: the notice that its live list was cut short | run-it | Every text cut counts; the several-brains rule it replaces goes |

**Tidied while the files were open** (one commit after the fourth pass; no behaviour change but one report label). Comments and prose that still described a rule a later pass replaced: any SessionStart hook where the rule is now the restore hook, and the line a text cut drops first. Lists of cuts that left out the "No … claim on: …" line. `unlookedPr`'s wording, which now names a PR gh did not answer beside one past the six. In code: a redundant `typeof`, a self-check local renamed off measure 6's word "misplaced", one row's description, and the report's cut label, now "missing where a cut could hide them".

**Not taken.** Whether a session then acted on the restore's lines. That reading is SMD-5185's PR 3, a labelled sample.
