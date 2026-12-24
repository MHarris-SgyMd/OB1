# 727. test-live [16]'s twins of [10]'s 429, deadlock and 403 rows go: about 9 to 18 s off the rest shard's job in CI, Brain Checks' longest by a lead of 7 to 33 s (SMD-5170)

**What changed.** In `db/test-live.ts` [16]:
- **The three 429 rows and the follow-on:** two workers under a 429 for any second judge call in flight; one pair meeting a 429 twice in a row, and the row it feeds ("…its second outage carries the first's probe schedule on"); a suspect retried alone meeting 429s. The judge stub's concurrency limit (`judgeLimitConcurrent`, `judgeCallsInFlight`), which only the first row set, goes with them, as does the case's reset of `judge429`. `judge429` itself stays: the polls-again row still meets a 429 through it.
- **The deadlock at a pair's write:** its seeds, its wait, its assertion and its variables. The write-error trigger loses its deadlock clause and becomes a plain string, as nothing drops that clause any more. The guard row, which continued the deadlock row's text with "…", now begins its own sentence.
- **The 403 probed first:** its entry in the twin-status table, and the branches of that loop's check and message that only it reached, with the `last_error` read they needed.
- **The comments** over each case say what the case still holds, that its removed twins went with SMD-5170, and which rows and suites hold their paths now.

**Why.** Since SMD-4308 both engines read a provider's error, or a write's database error, through `fault` and `followClassify` in `db/worker-bootstrap.ts` and `thoughtFault` in `db/claim-loop.ts`. Consolidation's own part is narrow: `judgePair` puts the answer's status on its error, and its fault host gives the shared code its follow flag and its probe. These rows did reach that part, but no more of it than other rows do. Every mutant of ci-parity's second pass (SMD-5073) that failed one of them also fails a row elsewhere: in [16], in [10] or in a unit suite.

**The time.** The rows' own CI time is 24.1 s. The first 429 row's 9.9 s includes the follower's start. The deadlock row's 3.3 s includes the trigger, a follower's start and the guard case. All of these stay: hence an estimate of about 18 to 21 s. CI measured less (Measured on CI, below). At ci-parity's second pass the rest shard's job came second in length. Since SMD-4882 rebalanced the shards, it has been the longest job by its own time in each of main's six push runs, from 93917b210 (run 49045921591) to ea7c6bb33 (run 49066622540). Its lead over the next job was 33, 25, 7, 8, 10 and 11 s, in that order. So the cut takes at most that lead off the longest job, 7 to 11 s in the last four runs, and the sleep or claims shard's job may become the longest. Brain Checks itself also waits on when a runner takes each job: at b82f3e536 (run 49047047652) the `long` shard's job started 45 s after the rest shard's and finished 8 s after it.

**Held.** The removal was made on main at b82f3e536, then checked on the maintainer's Mac in a scratch copy. There [16] ran as a one-section shard added to the copy's `SHARDS`, rather than in the whole rest shard:
- **Unmutated:** six assertions fewer than before, all passing, in 204 s on the Mac. Run twice more after review pass 1's code change: both passing, in 237 and 247 s.
- **Each mutant the ticket names, made one at a time:**
  - **[16]:** each still fails [16] rows, as many as the ticket expected: J1 19, J2 8, X6 12, C4 17, K23 20, K24 4, X1 4 and X4 2.
  - **The unit suites:** X1 and X4 still fail test-worker-bootstrap (three rows and one). C1 and C3 still fail test-engines (a row each).
- **The typecheck:** `.github/ci/typecheck.sh db` passes.

**Measured on CI.** The full rest shard passed in the draft pull request's Brain Checks (run 49071087350, main b99876ea merged in), with six assertions fewer than main's newest run. The rest shard's job was run twice more for [16]'s time:
- **[16] here:** 198.7, 182.3 and 199.8 s, median 198.7 s. The rest shard's job took 475, 440 and 478 s.
- **[16] on main:** 206.9 to 220.8 s, median 211.0 s, over the six push runs since the rebalance, from 93917b210 (run 49045921591) to ea7c6bb33 (run 49066622540). The three newest, which carry the row SMD-4632 added to [16], took 206.9 to 207.8 s.
- **The saving:** about 9 to 18 s. By median it is 8.5 s against the three newest and 12.2 s against all six; by mean, 13.7 and 18.4 s. That is less than the 18 to 21 s estimated, and runs on either side vary by up to 17 s.

The ticket's time check compared [16] with 207 s in run 48872192110, before SMD-4632's row.

**Tidied while the files were open.** After the four passes, a tidy read: the SMD-3311 comment says whose 429 rows went; in this record a verb that read as a noun, a split sentence, "the second pass" named as ci-parity's, and where the full rest shard runs.

**Review passes.**

| Pass | Finding | Caught | Fix |
| -- | -- | -- | -- |
| 1 | The SMD-3311 case's `finally` still reset `judge429`, which only the removed burst-table row set there | cold-read | the reset goes; the polls-again case resets its own |
| 1 | Two new comments pointed loosely: "the polls-again row below", 270 lines down in another case, and "four other [16] rows" unnamed | cold-read | the case named by its ticket and `judge429`; the four rows K24 fails named |
| 1 | `type: removed` would put a test-only change under the release's Removed, beside retired features; earlier test-only fragments use `changed` | cold-read | `changed` |
| 1 | The record stated [16]'s assertion count, which goes stale as rows come and go (check 45 keeps counts out of the docs; it does not read `changes/`) | cold-read | "six assertions fewer" |
| 1 | Whether a row beside a removed one leaned on it for setup or timing: the guard row now starts straight after the follower | run-it | none needed: in nine [16] runs no row of the three cases failed but under its own mutant |
| 2 | The Changelog and title read as Brain Checks itself getting 18 to 21 s shorter; at b82f3e536 the long job, started 45 s later, finished after the rest | cold-read | "the longest job by its own time"; a time paragraph saying when the cut shortens Brain Checks |
| 2 | The ticket's time baseline, 207 s, is one of three main runs whose [16] ranged 207 to 221 s; the base's is 215.2 s | cold-read | the base's time and the spread recorded, left for CI |
| 2 | "Every mutant that failed them still fails another row" left open which mutants, and that C1 and C3 now fail rows outside [16] only | cold-read | the second pass's mutants, failing a row in [16], [10] or a unit suite |
| 2 | "Held nothing consolidation does differently" overstated: the rows did reach `judgePair` and the fault host, only not alone | cold-read | said so |
| 2 | The Changelog ran long with detail the Record holds, said "repeat [10]'s twins" backwards, and called test code "no code" | cold-read | shortened; "No behaviour changes: the rows are tests", as SMD-4143's |
| 2 | Three comments said "the shared code holds it", where a row and a suite do; the tier row was unnamed | cold-read | each names the [10] row and the suite; SMD-4352's row named |
| 2 | Whether any open ticket, CI file or doc names the removed rows | run-it | none but `docs/ci-parity-coverage.md`'s dated pass, left as history |
| 3 | The time claim rested on two runs; main's four push runs since show the rest shard's job longest by only 7 to 11 s, so the cut takes about that lead off Brain Checks' longest job, not 18 to 21 s | cold-read | the six runs' leads recounted from their job times; Changelog, title and the time paragraph say so |
| 3 | "The rows' own CI time is 21.8 s" copied the ticket's Verify sum, made before the 403 row joined; the six rows' own times sum to 24.1 s | cold-read | 24.1 s |
| 3 | "The long job" read as "the longest job" in a paragraph about the longest | cold-read | "the `long` shard's job" |
| 3 | The deadlock case's "Before, each was recorded failed" lost its contrast with the deadlock row gone; the SMD-3311 comment named only the 408 of what its case still holds, and said the shared code was [10]'s | cold-read | the sentence dropped; the case's three rows named, the path "shared code, held by [10]'s rows and test-worker-bootstrap" |
| 3 | The comments named rows in words a search would not find | cold-read | each row quoted by its opening words |
| 3 | Held said "in 204 s" beside CI's 215.2 s, though timed on the Mac, and named a shard only the scratch copy has; runs were named by commit in one paragraph and by id in another | cold-read | "on the Mac", the scratch copy's `SHARDS`; each run named by both once |
| 3 | Review pass 1 changed code after the mutant runs (the `judge429` reset) | run-it | [16] run unmutated twice more, on the tree after pass 2 (pass 3 changed comments only): both passing |
| 4 | Main moved past the branch's base, and SMD-4632 added a row to [16]: a merge could meet these hunks, or the new row lean on what is removed | run-it | its row sits about 600 lines from the nearest hunk here (the judge stub's) and uses none of the removed names; [16]'s time baseline read over main's six runs since the rebalance (206.9 to 220.8 s) rather than the base's one |
| tidy | "Expect [16] at about 186 to 193 s" took its low end from the three newest runs and its high end from the six runs' median | cold-read | 186 to 190 s, against the three newest: 206.9 to 207.8 s less 18 to 21 s |
| CI | The record expected [16] at 186 to 190 s and the rest shard's job 18 to 21 s shorter; three CI runs read [16] at 182.3 to 199.8 s | run-it | the rest shard's job run twice more; the measured saving, about 9 to 18 s, replaces the estimate in the Changelog, the title and the record |
