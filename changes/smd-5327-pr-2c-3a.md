---
type: added
bump: minor
tickets: [SMD-5327]
migrations: []
---

## Changelog

The agent runner's rework round has its step 8 and leased push: `roundPush` checks the ticket and its work again, tried three times 30 then 90 seconds apart, renews the published run's claim, reads `main` again just before the push, writes the head it pushes before git runs, and pushes it leased on the head the round started from, each end written into the round's entry and its own record, a round ended for an outage or a newer `main` counted toward no cap (SMD-5327).

## Record

A rework round's step 8 and leased push (SMD-5327)

PR 2c-3a of SMD-5327, the first of 2c-3's two (the maintainer's split, 2026-12-29). The design is `docs/agent-runner.md`, "Responding to review" ("Before the push", "The push", "The limits", "What a round leaves"), item 18 of "Decided by the maintainer, 2026-12-28", and the maintainer's four calls of 2026-12-29 with the runner's defaults, recorded as "Decided by the maintainer, 2026-12-29". No live run calls it yet: PR 2d's `live-run --rework` does, in the tick that ran `run()`, under the same hold of the runner's lock.

**What changed.**
- **`round-push.ts` (new):** `roundPush(input, deps)` returns a `RoundPushEnd` (`kind`, `outcome`, `labelKept`, `pushed`, `note`; `acted`, `closed`, `claimLost` from review pass 3) for SMD-5328 and writes no fate, label, comment, release or stamp. In order: the round's records held to `run()`'s pushable result (throws, writing nothing, where they differ); step 8 (`preRoundPushCheck`, or `deps.step8` where a self-check stands one in), tried again while it throws, `ROUND_TRIES` (3) tries `ROUND_WAITS_MS` (30 s, 90 s) apart; a marked seam where 2c-3b's reads go; the claim's renewal with the published run's token and its stored lease, tried the same way, the ticket's claims listed after it past the lease's end (review pass 1; a lost answer within it lists nothing, review pass 2); `main` read again (`mainAtStep7`); the head written into the entry and the record stepped to `publish`; the leased push, its outcome and the end in one write of the entry, then the record's outcome.
- **`round-run.ts`:** `writeRoundHead` (once: a second write throws); `endRoundEntry` takes `again`, `step8End`, `pushed` and `claimLost` (review pass 1), `acted` and `closed` (review pass 3), written with the end; `mainAtStep7`'s `deps` narrowed to the `fetchMain` it reads.
- **`record.ts`:** `ReworkRound.step8End`, and `acted` and `closed` (review pass 3), each read only as `true`; `readRounds` counts no entry marked `step8End`, nor one marked `step7End` or `step8End` whose push is `no` though it wrote a head (item 18's "uncounted" failed as built: any head written counted); `ROUND_END_OUTCOMES` adds `published` and `handed-over`, so step 0 settles a round stopped between its entry and its record by the entry's outcome.
- **`github.ts`:** `pushOutcome` marks git's `[rejected] (stale info)` `stale`; `pushRound`'s refusal of a tampered config is `unsent` as well as final (nothing was sent: the round ends short). A first run's `pushBranch` is unchanged.
- **`claims.ts`, `reconcile.ts`:** `renewalOf` and `LAPSED_OTHERS` moved into `claims.ts`, as round code imports no `reconcile.ts`; `reconcile.ts` imports them back. From review pass 2, the lapse rule both read: `lapseBound`, `mayHaveLapsed` and `othersSinceLapse`, step 0's comparator moved from `reconcile.ts` unchanged. From review pass 1, `roundOutcomeOfPush`: `settleRoundPush` makes a round whose push it finds landed `published` (its own record, then its entry's outcome, its report kept again), and `settleRound` settles one whose entry already holds its push landed so.
- **`report.ts`:** fates `round pushed` (`published`) and `round handed over` (`handed-over`); a round at `publish` with no outcome reads `round pushable`; `RUN_MAX_MIN` 121 to 129 (`ROUND_PUSH_WAITS_MIN`, six, and one more `STEP7_READ_MIN`).
- **`run-events.ts`:** the `where` of `stepped`, `settled`, `claim-lost`, `claim-renewed`, `round-head-written`, `round-pushed`, `round-ended`, `renewal-answered` and `ticket-read` name `roundPush`; the design page's tables made again.
- **Comments:** `run.ts`'s `RoundResult`, `RoundPushable` and `run()` name `roundPush` for "2c-3's function"; `precheck.ts`'s caller and the reads 2c-3b adds.
- **Docs:** "Responding to review" (built so far, the cap, "Before the push", whose "answers `ok` today" now says for which acts and where 2c-3b reads them, "The push", "The limits", the ends and what a round leaves, `RUN_MAX_MIN`), cut 5b's 2c-3 line split in two, and the new dated section (item 12 at review pass 1); `scripts/agent-runner/README.md`'s 121 minutes to 129 and the new check's line. Earlier dated sections unchanged: no line there is false (2026-12-22's items 1, 3, 5, 7 and 8 name "2c-3", which 2c-3a and 2c-3b are).
- **CI:** `round-push-check.ts` (new), its step in `brain-checks.yml`, its `db/ci-parity.sh` row, and its two `check-consistency.ts` entries (the fixture's `README.md` and change record, named, not read).

**Ends.** Each writes the entry's end, then the round's record's outcome. The label is SMD-5328's to write; the column says what the end asks.

| End | `pushed` | Outcome | Fate | Label | Counted toward the cap |
| --- | --- | --- | --- | --- | --- |
| step 8 `again` | none, no head | env-failure | round environment end | kept | no (`again`) |
| step 8's reads failing 3 times | none | env-failure | round environment end | kept | no (`step8End`) |
| step 8 `closed` (ticket closed, deleted, archived; the entry marked `closed`) | none | handed-over | round handed over | left as it is | yes |
| step 8 `acted` (the entry marked `acted`); its read limits alone, said as nobody's act, not marked | none | handed-over | round handed over | off | yes |
| the claim's token gone (`claimLost`: step 0's hand-over, SMD-5328 writes nothing) | none | handed-over | round handed over | off | yes |
| the token unreadable; the renewal failing 3 times | none | env-failure | round environment end | kept | no (`step8End`) |
| the claim no longer the runner's (`claimLost` written in the entry's end's write; step 0's hand-over) | none | handed-over | round handed over | off | yes |
| past the lease's end, another claim since it (`claimLost`) | none | handed-over | round handed over | off | yes |
| ... the claims unlisted 3 times | none | env-failure | round environment end | kept | no (`step8End`) |
| `main` again: any end, `merge` or `back` | none | env-failure | round environment end | kept | no (`step7End`) |
| pushed | yes | published | round pushed | off | yes |
| refused for a workflow | no | env-failure | round environment end | kept | no (`step7End`) |
| refused before sent, for good (descent, tampered config) | no | work-failure | round ended short | off | yes |
| lease stale, or another refusal of GitHub's | no | handed-over | round handed over | off | yes |
| a forced update | yes | handed-over | round handed over | off | yes |
| any refusal for good, a stale lease among them, after a try not known to have landed: the branch read, at the head | yes | published, a hand-over kept | round pushed, or handed over | off | yes |
| ... elsewhere, gone or unread; at the start head as above | maybe | the end's | the end's | the end's | the end's, while unsettled |
| not sent, 3 tries | no | env-failure | round environment end | kept | no (`step8End`) |
| not known to have landed: branch at the head | yes | published | round pushed | off | yes |
| ... at the start head after 3 tries (review pass 3: the last try may land after its read) | maybe, then no from step 0 | env-failure | round environment end | kept | while unsettled; no once not landed (`step8End`) |
| ... later tries never sent, the branch read once more at the start head | no | env-failure | round environment end | kept | no (`step8End`) |
| ... at another commit, or gone | maybe | handed-over | round handed over | off | yes |
| ... where it is unread | maybe | env-failure, `published` once step 0 finds it landed | round environment end, then round pushed | kept | while unsettled, and once landed; not if not landed (`step8End`) |

**`RUN_MAX_MIN`.** The maintainer's answer said about five minutes; the arithmetic gives eight: the waits between tries of the three retried steps, step 8, the renewal and the push, 30 + 90 seconds each, six minutes, and the read of `main` just before the push, counted as step 7's reads are, two. Each try's own time sits in the 20 minutes over, as a first run's publish did. Review pass 1's list of the claims is tried within the renewal's tries, so adds no wait.

**Departures from the brief, each said.** Step 8's check is injectable (`deps.step8`), `preRoundPushCheck` where absent, so the rows drive its four answers and its throws without a stubbed Linear; `precheck-check.ts` holds `preRoundPushCheck` itself. A token gone hands the round over and one unreadable ends it marked `step8End`, unretried. The renewal sends the branch, as CLAUDE.md's renewals do. The renewal's new lease end is not written into the published run's record (`leaseEnd`), so step 0 past the old end lists the claims, as it does today. At item 18, an end for a newer `main` not kept or not compared is marked `step7End` too (the brief's "any end"), where step 7 counts those.

**Held.** Counted on this branch off `main` 774dd4155, Bun 1.5.0: `round-push-check.ts` new, 52 rows (one runs `run()` then `roundPush` over github.ts's `appClient` against a local bare "GitHub"; one folds the 68 records the others leave through the run's machine as step 0 does, none read otherwise); `report-check.ts` 292 to 295; `reconcile-check.ts` 530 to 532 (its `published` "no outcome" row now `passed`); `github-check.ts` 352 to 355; every other runner self-check unchanged and passing.

**Mutants.** 51, on copies outside the repository made by `git checkout-index`, each a one-place edit run against its check, a kill counted only by the row written for it: the head written before step 8, the tries one fewer and one more, the waits dropped and swapped, each step 8 answer, each renewal end and its `closed` flag, the token gone, item 18's end and its mark, the head and the step written after git, the push's outcome written apart from its end, each way a push ends, two of the preconditions (the step, a head already written: review pass 1 found the other ten had no row), `readRounds`' three new clauses, each new outcome of `ROUND_END_OUTCOMES`, `endRoundEntry`'s new fields, `writeRoundHead`'s guard, the `stale` and `unsent` marks, the fates and `RUN_MAX_MIN`'s two parts, and `renewalOf` moved. 50 failed their own row; one, a round at any step but `review` read as pushable, survived (no row read another step): `report-check.ts` gained that row, and it failed it. 51 of 51.

**Not taken.** 2c-3b's reads (an approval by `maintainerGithubLogin` after the label's add, the PR closed and reopened since it, the feedback compared by body and `editedAt`); what each end writes on the ticket, the PR and the claim, and the claim's `work` stamp, SMD-5328's; PR 2d's assembly of the deps and its own end-to-end row. Open for the maintainer (review pass 3): a write of `roundPush`'s that throws (a full or read-only disk) is settled by step 0 as a round that died, a work failure, counted, so a disk outage there spends a round where the other outages don't; and step 8's read limits alone end a round handed over, where a first run's publish hands the same answer back as a work failure.

**Review pass 1.** Two reviewers' cold reads, reviewer A's crash simulator (a stop after each record write, step 0 run twice on each) and lost-renewal simulation, reviewer B's probes over real git (a "GitHub" with its hooks live) and 47 mutants, then the maintainer's call of 2026-12-29 ("Uncounted": a push-phase outage), recorded as item 12 of that day's section.

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | A round that died after its push landed settled `work-failure` ("ended short"): `settleRoundPush` wrote `pushed` yes on its entry and never its own outcome; a `maybe` step 0 then found landed left `env-failure` | cold-read, run-it | `roundOutcomeOfPush`: `settleRoundPush` makes the round's own record `published` (then its entry's outcome, its report kept again); `settleRound` settles a round whose entry already holds its push landed so, by the taken outcome too |
| 1 | A push that landed recorded as nothing landed: the branch at another commit after a push not known to have landed, and a stale lease on a retry after such a push, wrote `pushed` no | cold-read, run-it | both `maybe`, still handed over, so step 0 settles them from the PR's commits |
| 1 | No row for item 18's `back` answer, nor for the `merged` it is read against: both mutants survived | mutant | rows with step 7's merge: `main` reset to the round's own (`back`, step7End, no push), and still at the merged `main` (pushed) |
| 1 | Ten preconditions with no row (a round's number, published run, start head, head, gate, record a round's, the PR, branch and claim, the entry ended, the ids, the branch's name); the build's record said "the preconditions" were mutated, where two were | mutant | a refusal row for each, its words, no read and no byte of either record written; the claim here corrected |
| 1 | `claimLost` and the entry's end in two writes: a stop between left the claim lost with the round's entry open | cold-read, run-it | one write: `endRoundEntry`'s `claimLost` |
| 1 | A renewal tried again after a lost answer missed a lapse: the lost answer alone named the claim made meanwhile | cold-read, run-it | past the lease's end, or after a lost answer, the ticket's claims listed as step 0 lists them: another since hands over (`claimLost`), a list unread tried, then step8End (the lost answer's half undone by review pass 2: within the lease's end no lapse was possible) |
| 1 | More mechanisms with no row: a token unreadable against gone, of another claim, no brain key, `mainAtStep7` throwing, an earlier `claimLost` kept, and the descent check's git failing (exit 128) against refusing (exit 1) | mutant | a row each; the descent check already answered a git failure unsent and not final, its row now holds it |
| 1 | A push that couldn't be sent, or never landed, past its tries, counted toward the cap: an outage spent a round | cold-read | the maintainer's call: marked `step8End` (the same mark, as `readRounds` reads both alike), not sent, still at the start head, and a `maybe` with the branch unread; a `maybe` found not landed counts toward no cap, one found landed counts |

The still-at-the-start-head end is marked too: a push sent three times that never lands is one of the call's "never lands". A push not sent after an earlier try was sent and read not landed stayed `no` at pass 1; review pass 2 reads the branch once more first, as that push may have landed since.

**Held at pass 1.** `round-push-check.ts` 52 to 101 (some run step 0 over what a round leaves, and fold every record it then holds: 168 records in all); `reconcile-check.ts` 532, three rows now expecting `published` for a round that died with its head the PR's; `report-check.ts` 295 and `github-check.ts` 355 unchanged. Mutants, on copies outside the repository made by `git checkout-index`, Bun 1.5.0: the build's 51 (anchors moved where the fixes moved them), reviewer B's 47, and 25 for this pass's mechanisms, a deletion and a boundary or second clause each, 123 in all. 122 failed their own row; one, reviewer B's push of `own.head ?? head`, is equivalent (the precondition makes the two one value).

**Review pass 2.** Two reviewers' cold reads: reviewer A's probes of step 0 over a round's records (a stop after each write, a round's directory unreadable or unwritable, a PR open and merged), reviewer B's probes over real git and 56 mutants, 16 surviving.

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 2 | A lost renewal answer alone listed the claims, from the runner's own claim's making: a sibling piece's claim renewed meanwhile handed the round over as `LAPSED_OTHERS`, the claim live | cold-read, run-it | listed only past the lease's end, from that end, by step 0's own comparator moved into `claims.ts` (`othersSinceLapse`, with `lapseBound`, `mayHaveLapsed`); `lostReply` dropped |
| 2 | A round's own record that couldn't be read or written for now (EACCES, a failed write) threw, stopping its published run before the renewal, its PR's end and CI, every tick | cold-read, run-it | `roundPushed` answers `mends`: the push left unsettled, read again within the wait as a list of commits unread, the claim renewed meanwhile; past the wait the end settles, the push unknown |
| 2 | A stop between the round's record made `published` and its entry's push left the round's report stale for good: the next tick found nothing to rewrite | cold-read, run-it | a round's record already `published` when its push is found landed has its report kept again |
| 2 | `roundPushed`'s docstring said a record not this run's round was said; it wasn't | cold-read | said (`isn't this run's round`), one left unsettled still unsaid |
| 2 | A try sent and not known to have landed, then two never sent, ended `no` with the branch unread, though the first may have landed late | cold-read, run-it | the branch read once more before that end, settled as after a try sent |
| 2 | 16 mutants survived: the lapse rule's clauses, five preconditions' clauses, `roundPushed`'s three guards and its two mending throws, the descent check's exit code | mutant | a row each (the lapse rule's in `claims-check.ts` too); the fixture's own claim renewed at the renewal, as a real list holds it |
| 2 | `record.ts` said a `no` head marked `step7End` or `step8End` was a workflow refusal; since item 12 it may be a push never sent or never landed | cold-read | reworded |

Of the 16, two are equivalent: `isRound` already holds `round` an object (the `round === undefined` clause), and `git merge-base --is-ancestor` exits 0, 1 or 128 (the descent check's `=== 1`). A third thought equivalent, a revival naming none then listed, is killed by a row: such a renewal lists nothing.

**Held at pass 2.** Off `main` a3cd3fefb, Bun 1.5.0: `round-push-check.ts` 101 to 115 (196 records folded, none read otherwise); `reconcile-check.ts` 532 to 542; `claims-check.ts` 83 to 94; `report-check.ts` 295 and `github-check.ts` 355 unchanged; every other runner self-check passing. `check-copies.ts` unchanged at 121 copies.

**Mutants at pass 2.** 194, on copies outside the repository made by `git checkout-index`, Bun 1.5.0: pass 1's 123 rerun, anchors moved where this pass moved them, less one retired (the lost answer's flag, gone); reviewer B's 56 of this pass (55 distinct) less two retired (the lost answer's flag, and `from` always the bound, which the code now is); and 18 for this pass's mechanisms, a deletion and a boundary each (the said guard a deletion alone). 190 failed their own row. Four survived: three equivalent (the push of `own.head ?? head`, as at pass 1; `round === undefined` beside `isRound`, which holds it an object; the descent check's `=== 1`, as `--is-ancestor` exits 0, 1 or 128), and one boundary, `roundPushed` returning the round's directory for a hand-over already settled too, whose effect is its report kept once more.

**Review pass 3.** Two reviewers' cold reads: reviewer A's probes of `roundPush` and of step 0 over a round's records, with 31 mutants of the lapse rule, the late read and the mends branch; reviewer B's probes over real git (a renewal released, step 8's read limits, refusals after a try sent).

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 3 | A claim lost (the renewal saying so, or its token gone) ended as a step 8 hand-over, telling SMD-5328 to release, relabel and comment, where step 0's next tick settles the published run taken and owes all three itself | cold-read, run-it | `RoundPushEnd.claimLost`; the docblock, "Before the push", "What a round leaves" and item 11 say step 0 owns that hand-over and SMD-5328 writes nothing for it |
| 3 | Step 8's `closed` left nothing on disk but words, and its read limits alone (neither `acted` nor `closed`) were said "handed over" as an act | cold-read, run-it | `RoundPushEnd.acted` and `closed`; the entry marked `acted` or `closed` (`endRoundEntry`), `settleRound` saying a closed one; read limits said as nobody's act, with what a first run's publish does with them |
| 3 | After a try sent and not known to have landed, a refusal for good (tampered config, GitHub's `cannot lock ref`, a workflow) wrote `no` with the branch unread, a stale lease `maybe` even with the branch at the round's head, and the last try ended `no` on the read made right after it | cold-read, run-it | `unlessLanded`: the branch read first (at the head, landed; elsewhere or unread, `maybe`, the end's kind kept); the last try left `maybe` for step 0; pass 1's stale-lease `maybe` folded in, which a surviving mutant showed redundant |
| 3 | Past the wait, a push the PR shows landed, its round's own record unwritable, stayed `maybe` and unsaid | cold-read, run-it | the entry written `yes` with its outcome all the same, the record saying why its own record wasn't made published; a push left unknown for good said once |
| 3 | What 2d does when a write of `roundPush`'s throws was undocumented | cold-read | documented ("The push", `RoundPushEnd`): nothing for SMD-5328, step 0 settles the round; a disk outage there spends a round, open for the maintainer |
| 3 | `record.ts`, `round-run.ts` and item 10 said `step8End` and a push left `maybe` narrower than built | cold-read | reworded; item 10 corrected (this PR's own section) |
| 3 | `ROUND_PUSH_WAITS_MIN` hard-coded the three retried steps and summed `ROUND_WAITS_MS` whatever the try count | cold-read | from `ROUND_RETRIED_STEPS`, `ROUND_TRIES` and `ROUND_WAITS_MS`; `RUN_MAX_MIN` still 129, pinned |

The last try left `maybe` is a departure from the fix as asked (read the branch again first): a second read right after the first sees nothing new. Step 0 then finds it not landed at its next tick, `no`, uncounted, as item 12 asks.

**Held at pass 3.** Off `main` b315442ca, Bun 1.5.0: `round-push-check.ts` 115 to 137 (two rows expecting `maybe` where they expected `no`); `reconcile-check.ts` 542 to 545 (the past-the-wait row split, its push now written landed); every other runner self-check passing; `check-copies.ts` unchanged at 121 copies.

**Mutants at pass 3.** 244, on copies outside the repository made by `git checkout-index`, Bun 1.5.0: pass 2's 194 rerun, anchors moved where this pass moved them, less four retired (the stale lease's direct `maybe`, folded into `unlessLanded` after one of them survived as redundant); reviewer A's 31 of this pass less two (its retry-always is pass 2's unbounded retry on this code; its mends message's `within` is gone); and 25 for this pass's mechanisms, a deletion and a boundary each, among them the fold's own. The 42 on the push's path were run again on the folded code. 238 failed their own row. Six survived: four as at pass 2 (three equivalent, and the boundary of a settled hand-over's report kept once more), and two of reviewer A's equivalent in effect (`roundPushed` without its unsettled return still returns null, saying one line more; the mends branch naming the round's directory keeps a report that can't be read or written, or the same one).
