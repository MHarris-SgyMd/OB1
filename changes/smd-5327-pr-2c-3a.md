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
- **`round-push.ts` (new):** `roundPush(input, deps)` returns a `RoundPushEnd` (`kind`, `outcome`, `labelKept`, `pushed`, `note`) for SMD-5328 and writes no fate, label, comment, release or stamp. In order: the round's records held to `run()`'s pushable result (throws, writing nothing, where they differ); step 8 (`preRoundPushCheck`, or `deps.step8` where a self-check stands one in), tried again while it throws, `ROUND_TRIES` (3) tries `ROUND_WAITS_MS` (30 s, 90 s) apart; a marked seam where 2c-3b's reads go; the claim's renewal with the published run's token and its stored lease, tried the same way; `main` read again (`mainAtStep7`); the head written into the entry and the record stepped to `publish`; the leased push, its outcome and the end in one write of the entry, then the record's outcome.
- **`round-run.ts`:** `writeRoundHead` (once: a second write throws); `endRoundEntry` takes `again`, `step8End` and `pushed`, written with the end; `mainAtStep7`'s `deps` narrowed to the `fetchMain` it reads.
- **`record.ts`:** `ReworkRound.step8End`, read only as `true`; `readRounds` counts no entry marked `step8End`, nor one marked `step7End` or `step8End` whose push is `no` though it wrote a head (item 18's "uncounted" failed as built: any head written counted); `ROUND_END_OUTCOMES` adds `published` and `handed-over`, so step 0 settles a round stopped between its entry and its record by the entry's outcome.
- **`github.ts`:** `pushOutcome` marks git's `[rejected] (stale info)` `stale`; `pushRound`'s refusal of a tampered config is `unsent` as well as final (nothing was sent: the round ends short). A first run's `pushBranch` is unchanged.
- **`claims.ts`, `reconcile.ts`:** `renewalOf` and `LAPSED_OTHERS` moved into `claims.ts`, as round code imports no `reconcile.ts`; `reconcile.ts` imports them back, unchanged.
- **`report.ts`:** fates `round pushed` (`published`) and `round handed over` (`handed-over`); a round at `publish` with no outcome reads `round pushable`; `RUN_MAX_MIN` 121 to 129 (`ROUND_PUSH_WAITS_MIN`, six, and one more `STEP7_READ_MIN`).
- **`run-events.ts`:** the `where` of `stepped`, `settled`, `claim-lost`, `claim-renewed`, `round-head-written`, `round-pushed`, `round-ended`, `renewal-answered` and `ticket-read` name `roundPush`; the design page's tables made again.
- **Comments:** `run.ts`'s `RoundResult`, `RoundPushable` and `run()` name `roundPush` for "2c-3's function"; `precheck.ts`'s caller and the reads 2c-3b adds.
- **Docs:** "Responding to review" (built so far, the cap, "Before the push", whose "answers `ok` today" now says for which acts and where 2c-3b reads them, "The push", "The limits", the ends and what a round leaves, `RUN_MAX_MIN`), cut 5b's 2c-3 line split in two, and the new dated section; `scripts/agent-runner/README.md`'s 121 minutes to 129 and the new check's line. Earlier dated sections unchanged: no line there is false (2026-12-22's items 1, 3, 5, 7 and 8 name "2c-3", which 2c-3a and 2c-3b are).
- **CI:** `round-push-check.ts` (new), its step in `brain-checks.yml`, its `db/ci-parity.sh` row, and its two `check-consistency.ts` entries (the fixture's `README.md` and change record, named, not read).

**Ends.** Each writes the entry's end, then the round's record's outcome. The label is SMD-5328's to write; the column says what the end asks.

| End | `pushed` | Outcome | Fate | Label | Counted toward the cap |
| --- | --- | --- | --- | --- | --- |
| step 8 `again` | none, no head | env-failure | round environment end | kept | no (`again`) |
| step 8's reads failing 3 times | none | env-failure | round environment end | kept | no (`step8End`) |
| step 8 `closed` (ticket closed, deleted, archived) | none | handed-over | round handed over | left as it is | yes |
| step 8 any other reason (`acted` among them) | none | handed-over | round handed over | off | yes |
| the claim's token gone | none | handed-over | round handed over | off | yes |
| the token unreadable; the renewal failing 3 times | none | env-failure | round environment end | kept | no (`step8End`) |
| the claim no longer the runner's (`claimLost` written) | none | handed-over | round handed over | off | yes |
| `main` again: any end, `merge` or `back` | none | env-failure | round environment end | kept | no (`step7End`) |
| pushed | yes | published | round pushed | off | yes |
| refused for a workflow | no | env-failure | round environment end | kept | no (`step7End`) |
| refused before sent, for good (descent, tampered config) | no | work-failure | round ended short | off | yes |
| lease stale, or another refusal of GitHub's | no | handed-over | round handed over | off | yes |
| a forced update | yes | handed-over | round handed over | off | yes |
| not sent, 3 tries | no | env-failure | round environment end | kept | yes |
| not known to have landed: branch at the head | yes | published | round pushed | off | yes |
| ... at the start head, 3 tries | no | env-failure | round environment end | kept | yes |
| ... at another commit, or gone | no | handed-over | round handed over | off | yes |
| ... where it is unread | maybe | env-failure | round environment end | kept | yes, its push settled by step 0 |

**`RUN_MAX_MIN`.** The maintainer's answer said about five minutes; the arithmetic gives eight: the waits between tries of the three retried steps, step 8, the renewal and the push, 30 + 90 seconds each, six minutes, and the read of `main` just before the push, counted as step 7's reads are, two. Each try's own time sits in the 20 minutes over, as a first run's publish did.

**Departures from the brief, each said.** Step 8's check is injectable (`deps.step8`), `preRoundPushCheck` where absent, so the rows drive its four answers and its throws without a stubbed Linear; `precheck-check.ts` holds `preRoundPushCheck` itself. A token gone hands the round over and one unreadable ends it marked `step8End`, unretried. The renewal sends the branch, as CLAUDE.md's renewals do. The renewal's new lease end is not written into the published run's record (`leaseEnd`), so step 0 past the old end lists the claims, as it does today. At item 18, an end for a newer `main` not kept or not compared is marked `step7End` too (the brief's "any end"), where step 7 counts those.

**Held.** Counted on this branch off `main` 774dd4155, Bun 1.5.0: `round-push-check.ts` new, 52 rows (one runs `run()` then `roundPush` over github.ts's `appClient` against a local bare "GitHub"; one folds the 68 records the others leave through the run's machine as step 0 does, none read otherwise); `report-check.ts` 292 to 295; `reconcile-check.ts` 530 to 532 (its `published` "no outcome" row now `passed`); `github-check.ts` 352 to 355; every other runner self-check unchanged and passing.

**Mutants.** 51, on copies outside the repository made by `git checkout-index`, each a one-place edit run against its check, a kill counted only by the row written for it: the head written before step 8, the tries one fewer and one more, the waits dropped and swapped, each step 8 answer, each renewal end and its `closed` flag, the token gone, item 18's end and its mark, the head and the step written after git, the push's outcome written apart from its end, each way a push ends, the preconditions, `readRounds`' three new clauses, each new outcome of `ROUND_END_OUTCOMES`, `endRoundEntry`'s new fields, `writeRoundHead`'s guard, the `stale` and `unsent` marks, the fates and `RUN_MAX_MIN`'s two parts, and `renewalOf` moved. 50 failed their own row; one, a round at any step but `review` read as pushable, survived (no row read another step): `report-check.ts` gained that row, and it failed it. 51 of 51.

**Not taken.** 2c-3b's reads (an approval by `maintainerGithubLogin` after the label's add, the PR closed and reopened since it, the feedback compared by body and `editedAt`); what each end writes on the ticket, the PR and the claim, and the claim's `work` stamp, SMD-5328's; PR 2d's assembly of the deps and its own end-to-end row.
