# 680. ci-parity's time and its rows that catch nothing another does, measured — two removals filed, and the sweep shard's longest section kept as the only suite run that holds the scheduler's re-embed limits (SMD-4984)

**What changed.** `docs/ci-parity-coverage.md`, a record of one day's measuring on main at f36da460:
- **Cost per row.** Three ci-parity runs, every row's seconds by lane. Two test-live shards set the run's length, sweep (542 s median) and rest (540 s); every other lane ends sooner. Within them, [38p] is 359 s of the sweep shard and [16] 249 s of the rest shard.
- **Rows that cannot fail.** Every row's script was searched for constant conditions, for lines many tickets have had to edit (SMD-4728's count guard tops that count at 103 tickets), and for skips. test-schema's 102 last-definer pins were tested with a stand-in migration redefining `update_thought`: unchanged, it fails 14 rows, each naming 148 as the last definer; broken three ways with its literal pins out, each is still failed by five or six rows that read the installed function. test-mcp's tool-order row is the only row holding the order. test-jev's [9] to [11] skip in CI and here alike, and pass by hand against the pinned model.
- **Rows that repeat each other.** Fourteen mutants, of the outage logic three workers share and of the sleep scheduler's re-embed limits, run against test-worker-bootstrap and test-live's [10], [16] and [38p]. The unit suite fails every mutant of the shared logic; of the two suites the scheduler mutants were run against, only [38p] fails six of the seven; the "innocent first" poison rows of [10] and [16] fail under no mutant their "poison first" siblings pass.
- **Ways ci-parity differs from CI.** Check 35 already holds the two to each other; what it excuses or does not read is listed.

**Why.** `db/ci-parity.sh` runs before every push: 130 rows and about 24,550 assertions in about 9 minutes. Rows are added with each ticket and review pass, and none had been removed except when a later pull request ran into one (SMD-4728). Nobody had looked across the whole run for rows that cannot fail or that fail only beside another.

**Held.** No check holds a report's findings; each follow-up's Verify holds its own. Each figure was read from saved output (the runs' logs, the section and row timings, the stand-in, kill-map and mutant logs) or recounted from the tree at f36da460, and every mutant ran in a scratch worktree outside this one, restored after. Check 45 holds the report to the rule that no page states a suite's assertion count.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The pins were counted by a literal-form grep: 94, in 61 lines | run-it | the TypeScript parser's count: 102 in 64 assertions, 18 pins alone |
| 1 | Two of the five rows left with the pins "out" were pins on `update_thought` in loops the edit did not reach | cold-read | the stand-in's table says so |
| 1 | The rows failing the broken bodies were called behaviour; for the fingerprint lock they read the installed text | cold-read | said which |
| 1 | [38p]'s two longest scenarios hold six of the seven scheduler mutants, not four | cold-read | corrected |
| 1 | P4 fails [16]'s innocent-first row too, which the table said passed | cold-read | the table split by section |
| 1 | The churn ranking left out three larger groups that gather many lines | cold-read | named, and why they are not one line's edits |
| 2 | The ticket's notes ask for the Linux figure beside the Mac's; SMD-5024 had none | cold-read | timed from three CI runs' line stamps: 10.3 s, and 10.3 to 11.8 s |
| 2 | Step 3's sample left out the pair lane and the database-free lane's longest rows, which the ticket named, without saying so | cold-read | named among what step 3 did not reach |
| 2 | The database-free workers were "about 455 s each"; each run's sums are 444 to 474 s | run-it | corrected |
| 3 | The record's title said both shards that set a run's length hold rows no other suite holds; that was shown for [38p] only, every [16] kill being [10]'s and the unit suite's too | cold-read | the title names [38p] alone |

**Tidied while the files were open.** The report's Result list puts [38p] beside the shard it sets, before the per-row findings, and three of its longer sentences are split; no figure or finding changed.

**Follow-ups.**
- **SMD-5022:** remove test-schema's last-definer pins, keeping each assertion's other terms.
- **SMD-5024:** remove the two "innocent first" rows, or rewrite them to hold the retry they name. Both are open flakes (SMD-4586, SMD-4496); [10]'s failed in this spike's fourth run.
