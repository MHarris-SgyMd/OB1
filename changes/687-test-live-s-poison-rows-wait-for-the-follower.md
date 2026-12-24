# 687. test-live's poison rows wait for the follower's wait line before they stop it — the stop at the last claim's settling could cut the line, the signature of all nine of the ticket's sightings (SMD-4551)

**What happened.** At a poison thought's third outage alone, the worker begins an outage of its own and then records the thought failed (`claim-loop.ts`'s `thoughtFault`, then `recordFailedAndStop`). The follower, after the pass, says "the provider is not answering (…)" and waits (`afterPass` in `extract-entities.ts` and `consolidate.ts`). `afterPass` skips the wait once the follower is stopping. Each row's `followOver` stopped the follower at the first poll that found every claim settled. When the innocent thought was retried and finished before the poison's third outage, the poison's failed record settled the last claim, so that poll could come between the record and the wait line. The row then found no wait line after the failure line: `innocent retried last false, alone true; waits after the failure false`, every other term holding. That is the signature of all nine sightings on the ticket: five of [16]'s poison-first row (two of them name no ordering, and are taken to be the row the ticket was filed on), the last on main after SMD-5024's merge; three of [16]'s innocent-first row; and one of [10]'s innocent-first row. [10]'s poison-first row has none on this ticket.

**Which reading.** The ticket left three readings open (SMD-4586's question): the follower waits and the row cut it off, the follower has no reason to wait, or it should wait and does not. It is the first. The follower does wait: the third alone failure begins the outage, so the provider is waited for whether or not anything is left in the pool. A scratch mutant held `afterPass` back 1.5 s before it reads whether the follower is stopping, which makes the cut certain whenever the poison settles last. Under it, unfixed, [16]'s row failed in 3 of 3 runs with the sightings' signature word for word, the innocent not retried last in each; [10]'s passed in 3 of 3, the innocent retried last in each, so its poison never settled last.

**What changed.** Both sections' `followOver` take an `after` check. Once every claim is settled, a row that gives one polls on until the run's lines hold it or the follower ends, 10 s at most, and then stops the follower. Each poison row gives the check it asserts, the wait line after the failure line: one function in each row decides both when to stop and what the row asserts. No other row gives one, and no worker changed.

**Held.** The kill map ran on this branch in a scratch worktree outside this one, [10] and [16] each a shard of its own there; each mutant was restored after it ran, and the tree read as before.

| Mutant | [10] poison row | [16] poison row |
|---|---|---|
| none | passes | passes |
| R2 `afterPass` reads stopping 1.5 s late while an outage stands, three runs | passes, 3 of 3 | passes, 3 of 3 (2 with the innocent not retried last) |
| W1 the third alone failure begins no outage, so the follower goes on | fails: no wait line | fails: no wait line |
| P1 a suspect blamed at its fourth outage alone | fails | fails |
| P4 an outage while isolating drops the kept suspects | fails | passes |
| P6 a settled thought stays a suspect | fails | fails |
| P7 a suspect blamed alone drops the other suspects, three runs | fails, 3 of 3 | passes, 3 of 3 |

R2 keeps the delay to a pass that ends in an outage. The delay of the reading above (R1, run on the unfixed rows) held back every pass's end, and so failed the stop rows of both sections too; those rows are no part of this change.

W1 cuts the mechanism the wait term was added to hold: SMD-2641 PR 1's review pass 3 found consolidate's outage begun after the failure at three alone unheld, in consolidate's own copy then, and since SMD-4308 that code is `claim-loop.ts`'s, for both workers. Under it each row waits out its 10 s and fails, so a mutant that never prints the line costs a row 10 s and no more.

In every run where [16] passed P4 or P7 its row said "innocent retried last false". That is the escape SMD-5024 recorded: those mutants break a path the row takes only when the innocent is retried last, and test-worker-bootstrap fails them in every run. This change does not touch it. The runs here met the escape more often than SMD-5024's, where [16] failed P4 in its one run and P7 in 2 of 3: across the 14 runs of [16] here (the baseline, R1's, R2's, W1's and the P mutants'), its row said "innocent retried last false" in 11, and [10]'s in 1 of 14, against 3 of 19 for both rows in SMD-4984's saved logs.

With no mutant, [10] took 246 s and [16] 222 s, one run each, against 258 and 248 s in SMD-5024's run at a different load: the passing path adds only the polls, 250 ms apart, over the time the follower takes from the record to the line. Between the two it ends its pass, reads its counts and stamps its heartbeat, a few database round trips; that span was not timed.

**Not held.** The ticket's Verify, 20 runs of the claims shard and of the rest shard at a load average above 10, is to be run after the merge.

The repro ran on the kept poison-first rows only. The four innocent-first sightings, in rows SMD-5024 removed, show the same signature through the same `followOver`, and are read as the same cause, not reproduced.

**Tidied while the files were open.** The new comments and this record's sentences are reworded where they read two ways, the code unchanged.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The record had the poison recorded failed and then the outage begun; `thoughtFault` begins the outage first, and `recordFailedAndStop` writes the record after | cold-read | the order as the code has it, both functions named |
| 1 | "the passing path adds no wait": the extra poll sleeps 250 ms between checks | cold-read | "at most one 250 ms poll" |
| 1 | "as one function used for both" read as one function shared by both sections; each row has its own | cold-read | says one function in each row decides both |
| 1 | `followOver`'s docblock put the extra poll after the `ms` timeout too, where the code skips it | cold-read | the poll is said to follow only each claim finished |
| 1 | The record said W1 is the mutant the wait term was written for; SMD-2641 PR 1's pass 3 named the mechanism in consolidate's own copy, since moved to `claim-loop.ts` | cold-read | the pass's words, and where the code went |
| 1 | The title named this the one cause of all eight sightings; the repro ran the poison-first rows only | cold-read | the title says signature, and the innocent-first four are said read, not reproduced |
| 2 | The first commit's message said P1, P4, P6 and P7 fall as SMD-5024 recorded; [16] passed P4 and P7, where SMD-5024's runs failed them | run-it | the message reworded before the push; the record counts how often [16] met the escape here |
| 2 | "All eight sightings, both orderings and both sections": the ticket holds nine, and [10]'s are innocent-first only | cold-read | the nine counted by row and ordering |
| 2 | "Within milliseconds of the record" was never timed; the pass's end, its counts and the heartbeat's stamp come between | walkthrough | the span named and said untimed |
