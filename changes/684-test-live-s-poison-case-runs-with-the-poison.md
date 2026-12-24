# 684. test-live's poison case runs with the poison first only — the innocent-first ordering failed under no mutant its sibling passed, and was an open flake in both sections (SMD-5024)

**What changed.** [10] and [16] each ran their poison case, a thought crashing the provider beside an innocent one, in a `for (const poisonFirst of [true, false])` loop. The loop is gone. The poison-first case is kept as it was: its thoughts' texts, its terms and its row's words. The sections' header comments say "the poison first" where they said "in both orders".

**Why.** SMD-4984's kill map ran seven mutants of `ProviderOutage`, the outage logic three workers share, against both orderings. None failed an innocent-first row that its poison-first sibling passed. Both innocent-first rows were open flakes: [10]'s (SMD-4586) and [16]'s (SMD-4496). Each took about 10 s, of the claims shard and of the rest shard. At SMD-4984's base the rest shard was one of the two shards that set ci-parity's length; on main's tree as this branch starts from it, the sweep shard sets it alone (510 s, against the rest shard's 460 s, in SMD-4984's last run). So the cut eases load and drops two flaky rows; it does not end a run sooner.

**Held.** The kill map was run again on this branch, in a scratch worktree outside this one, with [10] and [16] each a shard of its own there; each mutant was restored after it ran.

| Mutant | test-worker-bootstrap | [10] poison first | [16] poison first |
|---|---|---|---|
| none | passes | passes | passes |
| P1 a suspect blamed at its fourth outage alone | fails | fails | fails |
| P4 an outage while isolating drops the kept suspects | fails | fails | fails |
| P6 a settled thought stays a suspect | fails | fails | fails |
| P7 a suspect blamed alone drops the other suspects, three runs | fails, 3 of 3 | fails, 3 of 3 | fails, 2 of 3 |
| P2, P3, P5 | fails | not run | not run |

With no mutant, [10] is 200 assertions and [16] 409, one fewer each than at SMD-4984's base (f36da460), and neither section otherwise changed since. Under P7, run beside the same two suites both times, [10] took 250, 251 and 251 s, against 270 s in SMD-4984's P7 run, and [16] 228, 238 and 229 s, against 252 s. (SMD-4984's unmutated run had [38p] beside them too, so it is not the one to compare.)

In ci-parity on this branch, the claims shard was 254 assertions in 442 s and the rest shard 1390 in 453 s, against 255 in 448 s and 1391 in 460 s in SMD-4984's last run, on main's tree as this branch starts from it. That is one run each, and run to run a shard varies by more than 10 s.

**Not held: P4, P6 and P7 are caught by the kept rows only some of the time.** Each kept row checks the innocent's retry after the poison is failed only when the stub was called with the innocent after its last crash: `!innocentLast || …`. Which suspect the pool hands out first is whichever went back last, so that differs from run to run.

Every kill of P4, P6 and P7 above came from that term alone: its row said "innocent retried last true, alone false", every other term it prints holding. P1's came from terms with no such condition: the alone lines and the crash count. In P7's run that [16] passed, the row said "innocent retried last false", and so did [16]'s row in SMD-4984's run of P6, which it passed. In SMD-4984's saved logs, mutated and not, the poison-first rows said "innocent retried last false" in 3 of 19 runs, and the innocent-first rows in 15 of 19. So the removed rows seldom ran the check. A kept row misses these three mutants in any run where its innocent was not retried last. test-worker-bootstrap fails all three in every run.

The maintainer chose, on 2026-12-10, to leave the kept rows so: in a run where the innocent is not retried last, the path these mutants break is not taken, so no term could catch them there; forcing the order would mean steering which claim the pool hands out first in test-live, which flakes; and the unit suite holds all three.

**Flakes.** SMD-4586 and SMD-4496 named the innocent-first rows, and close with them; their cause does not. Both read it the same way: with the innocent not retried last, the poison's failure settles the last claim, the row stops the run at the next poll, and the follower's wait line, printed after that, may not be among the lines. The kept rows meet that order too, in 3 of 19 runs above, and SMD-4551 is the failure it gives in [16]'s. It stays open, and its work is to hold [10]'s kept row as well.

**Tidied while the files were open.** The record's two longest paragraphs are split where their subject changes, every word kept.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The sections' times were set against SMD-4984's unmutated run, which ran [38p] beside them as well | cold-read | set against SMD-4984's P7 run, the same three suites side by side |
| 1 | The record named P7 alone as missed by chance; P4 and P6 are caught by the kept rows through the same term only | run-it | the paragraph names all three, and the term each kill came from |
| 1 | The changelog line's "about 10 s" read as a measured cut in ci-parity, where one run each showed 6 and 7 s | cold-read | it names the row's own time |
| 2 | The record called the rest shard one of the two that set ci-parity's length; on main's tree now the sweep shard sets it alone | run-it | the Why says so, and that the cut eases load, not a run's length |
| 2 | The record closed SMD-4586 and SMD-4496 with their rows; the cause both name, the run stopped before the wait line when the innocent is not retried last, is the kept rows' too | cold-read | the cause carried to SMD-4551, with [10]'s kept row added to it |
| 3 | The first commit's message called the rest shard one of the two that set ci-parity's length, as the record did before pass 2 | cold-read | the message reworded before the push |
| 3 | The record said the scratch edits were restored; the mutants were, and the shard split was left in the scratch tree | cold-read | it says each mutant was restored |
| 4 | The record said the kept row checks the retry only when the innocent was the last thought the stub was called with; `innocentLast` asks whether the stub was called with it after its last crash | cold-read | it says what the code asks |
