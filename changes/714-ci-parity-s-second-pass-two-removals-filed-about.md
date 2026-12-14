# 714. ci-parity's second pass: two removals filed, about 27 to 30 s, none in the cell that sets Brain Checks' length; [16]'s longest rows hold consolidation's own wiring, not copies of [10]'s (SMD-5073 / 5163 / 5170)

**What changed.** A dated second-pass section in `docs/ci-parity-coverage.md`, and a line at its top pointing there:
- **Time from CI.** Every part the ticket named, timed from Brain Checks run 48872192110 (main at f82c9128), by section or by a background leg's stamps. Also the longest jobs over main's eight push runs ending there: the sweep cell was the longest in all eight (536 to 568 s), leading the next by 57 to 101 s.
- **Rows a pull request must edit.** Lines added since f36da460, checked against the first pass's churn count. Its positive control, migration 161's commit, finds SMD-4728's guard at 102 tickets. No line added since has that shape. One added row is of the first pass's sentinel shape, and is named.
- **Rows that repeat each other.** 130 mutants, two void, besides the removal checks. Each target's first kill map but `test-thoughts`'s began by running it unmutated twice; `test-thoughts`, run under three mutants only, never failed. Each copy's files hashed equal after each kill map. A candidate, as the ticket defines it, is a row whose every failing mutant fails another row. Mutants aimed at each long candidate's own path, mostly the mutant its comment names, cleared most of them. Each removal filed was made in a scratch tree, with the mutants it named run again.
- **What to do.** Two removals. The rest are kept, each with its evidence; the table says which were not aimed at one by one. The parts not reached are named: run-check's self-check, and `db/retag.ts`'s own code behind [29].

**Why.** The first pass reached [38p], [16] and [10] through shared code alone, and named about 1,300 s of rows it did not reach. The first pass found two removals. Since SMD-5058 the full run is the draft pull request's Brain Checks, so the time that matters is CI's.

**Held.** No check holds a report's findings; each follow-up's Verify holds its own. Every figure was read from saved output, kept under `~/.cache/smd5073` on the maintainer's Mac:
- the CI job logs and the eight runs' job times;
- the step-2 output and its control;
- the kill-map specs, logs and results.

Every mutant ran in a scratch copy of the tree outside this worktree. Check 45 holds the report to stating no suite's assertion count.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | [38s] was said to have no candidate left; by the ticket's rule eleven were, 19.9 s, two of them 6.8 and 4.8 s | cold-read | three mutants aimed at them (A11, A12, A14) and A13 at a third; the 6.8 s row filed, SMD-5169 |
| 1 | [16] was judged by overlap with [10] alone; by the ticket's rule 33 rows were candidates, 89 s | cold-read | six classification mutants and two aimed ones; the two longest cleared; the three 429 rows filed, SMD-5170; the rest named |
| 1 | "No row of [10], test-engines or test-thoughts" covered suites rounds 2 and 3 were never run against | cold-read | a table of which suites each round ran against |
| 1 | SMD-5163 said no mutant could fail [5]'s silent row alone, with none aimed at its own path | cold-read | F11, on the registry's idle_s, failed no row, the silent row included; the ticket says so |
| 1 | The migrator mutants were never run against test-preflight, which runs `--reapply` and `--grant` | cold-read | run against both shards and test-search-path: test-preflight failed none, test-search-path failed G8 |
| 1 | [38t]'s "one candidate" was six | cold-read | R15 and R16 aimed at the 10.6 s row; R16, the row's own fix undone, failed it alone |
| 1 | Repo consistency's "400 to 406 s" came from the two runs where it was among the six longest | cold-read | its length in each of the eight runs: 309 to 406 s |
| 1 | The step-2 control's commit was misnamed and its output not saved | cold-read | named as migration 161's commit, output saved |
| 1 | Hashes were said to be checked after each mutant; they were checked after each kill map | cold-read | corrected |
| 2 | SMD-5169 rested on reading: `sleep.ts` does treat the switch directions differently, saying the longer limit only at a start under the judge model's pool | cold-read | A15, aimed at that, failed the row alone; SMD-5169 withdrawn; A17 failed the other switch row alone |
| 2 | SMD-5170's removal takes four assertions, not three: the second 429 run feeds a follow-on row | cold-read | named, and the scratch removal run: four fewer, every mutant still caught |
| 2 | The deadlock and 403 rows had the 429 rows' shape, yet were kept on a reason that was false for them | cold-read | K23 failed the deadlock row with 20 others; added to SMD-5170; the 403's own route still untested, said |
| 2 | X1 was described as reading a 429 as maybe-poison; it leaves a 429 to the probe | cold-read | corrected |
| 2 | test-broker's candidate count counted three rows twice, their labels ending in run-varying values | cold-read | 22, of which 21 other |
| 2 | "[38t] holds re-tag's scheduling alone" covered [29], which met no re-tag mutant | cold-read | limited to the two sections run |
| 2 | Several candidate groups had no line in the What-to-do table | cold-read | a line each, those not aimed at one by one said so |
| 2 | Step 2's "nothing a new migration must edit" missed an added sentinel row, migration 160's | cold-read | named |
| 2 | Each follow-up's removal had not been tried | run-it | each made in a scratch tree, its mutants run again: all still caught; SMD-5169's too, before A15 withdrew it |
| 3 | SMD-5170's and SMD-5163's Work named their rows loosely: no line ranges, the deadlock case spread over five places, dead stub code and stale comments unmentioned | walkthrough | exact ranges, the dead code and the comments to reword, in each ticket |
| 3 | SMD-5163's Work forbade the plain removal it offered, and its fold could not be done in place | walkthrough | removal only, with the import and the header that go with it |
| 3 | Both tickets' Verify named mutants whose edits lived only on the maintainer's Mac | walkthrough | each edit given exactly in the ticket |
| 3 | The deadlock row's 3.3 s includes the trigger, a follower's start and the guard case, so SMD-5170's saving was high | walkthrough | about 18 to 21 s, measured on [16]'s section time |
| 3 | The deadlock removal had never been run | run-it | run with K23, C1 and `tsc` in `db/`: all held |
| 3 | The 403 row's own route was untested: K22 never bit | run-it | K24 failed it with four other [16] rows; the row joins SMD-5170, its removal run |
| 3 | The first deadlock removal check removed [10]'s assertion, whose opening matched [16]'s | run-it | stopped, the trees checked restored, the start text made unique, rerun |

**Tidied while the files were open.** The second-pass section and this record read more plainly: long sentences split, totals marked as totals, a pronoun put beside what it means, one term kept for each thing, and F11 set apart from the two mutants that fail the broker row. No figure or claim changed.

**Follow-ups.**
- **SMD-5170:** remove [16]'s three 429 rows, the row the second feeds, its deadlock row and its 403 row: about 18 to 21 s of the rest shard, which runs in the job second in length by median, after the sweep's.
- **SMD-5163:** remove `test-broker` [5]'s silent-process row, with the row before it that grants its child a slot: about 9 s of a database-free suite, which eases load but does not shorten Brain Checks.
- SMD-5169, filed in pass 1 for a [38s] switch row, was withdrawn in pass 2.
