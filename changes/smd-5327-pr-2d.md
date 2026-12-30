---
type: added
bump: minor
tickets: [SMD-5327]
migrations: []
---

## Changelog

The agent runner runs a rework round by hand: `live-run --ticket SMD-n --execute --rework` runs step 0, takes the named ticket by the rework rule alone, and runs the round and its push under the bare repository's lock, saying what a person writes by hand until the tick's round lands; `--plan --rework` is a read-only look. A round's entry keeps where its feedback window ended (`agent-rework`'s add), and the next round's window starts there (SMD-5327).

## Record

A rework round run by hand (SMD-5327)

PR 2d of SMD-5327, the last of the round's PRs built by hand (the maintainer's split, 2026-12-17). The design is `docs/agent-runner.md`, "Responding to review" (its new "Built (SMD-5327 PR 2d)" paragraph among it), and the maintainer's four calls of 2026-12-30 with the runner's defaults, recorded as "Decided by the maintainer, 2026-12-30 (PR 2d)", a section of its own after 2c-3b's of the same day. Tested offline; the one real round runs after the merge (call 4).

**What changed.**
- **`live-run.ts`:** `--rework` (call 1), with `--plan` or `--execute` named, `--publish` beside it refused, the App's wiring and the read token loaded with it (`reworkIn`). `--execute --rework`: the lock and `ensureBareRepo`, the run's environment and step 0, the round's reads (`takeRound`: `readWorkFacts` for the one ticket, `readReworkTake`, `ticketFor`, `roundTakeOf`), then `runRework`: the lock asked, `heldAfterStepZero` with the round's own run and claim, `sessionSetup` (a first run's session checks, factored out of `runTaken`, which calls it unchanged), `runDepsFor` with no `mainNow`, `roundWiring`, `liveRound`. A throw is said and exits 1, nothing caught to write (call 3). `--plan --rework`: no step 0, `roundPlanLines` and a first run's lines on what it runs on (`runsOnLines`, shared with the first run's plan; `holdBare`, the lock and the fetch, shared too). `lockBareRepo` gains `held()`; `heldAfterStepZero` an optional `own`; `ExecEnv.appGit`, the self-check's local "GitHub". The header, `--help`.
- **`live-round.ts` (new):** `roundTakeOf` (the window's end `labels.reworkAt` as an ISO time), `roundClient` (the App's client over the run's bare repository and git's empty HOME), `roundWiring` (one round object to `run()` and `roundPush`; refuses the publish's wiring or the read token missing, no `fetchMain`, a HOME not an empty directory, a window's end not the add or after the read), `liveRound` (the lock before `run()` and before the push) and `roundTodo` (what a person writes by hand).
- **`rework-reads.ts`:** `readReworkTake`, the full rule over one ticket (`readRework`'s reads factored out as `reworkWorld`, its answers unchanged); `publishedRun`'s `lastReadAt` from the last landed entry's `windowEnd`, its `readAt` where it has none, one there but no time held (`readUnreadable`).
- **`rework.ts`:** `reworkReasons` returns `run` and `lastAdd` where it reaches its end; the held reason says the window's end can't be read.
- **`record.ts`, `run.ts`:** `ReworkRound.windowEnd`, optional, written by `run()` beside `readAt` (call 2); `readAt` stays the read time, so step 0's wait (`settleRoundPush`) is untouched.
- **`round-run.ts`:** `RoundInput.windowEnd`; `roundStart` refuses an end that isn't a time, a start not before the end, an end after the read; `roundTakenDigest` takes the round and digests `windowEnd` too.
- **`round-push.ts`:** `RoundPushInput.round` carries `windowEnd`; an end not `labels.reworkAt` ends the round marked `step8End`, after the digest's check.
- **Comments** that called `readAt` or `lastReadAt` the window's bound: `record.ts`, `rework.ts`, `rework-reads.ts`, `round-run.ts`.
- **Docs:** "Responding to review" (built so far, the window bullet, the selection's `heldAfterStepZero` line, the claim's `work` stamp now said SMD-5328's, 2c-3b's paragraph on the gap, the throw paragraph, "The limits", the round that ends short, "Built (SMD-5327 PR 2d)"), cut 5b's 2d line, the new dated section; `scripts/agent-runner/README.md`. Earlier dated sections unchanged: item 4 of 2c-3b's section (the add's time as `readAt`) is history, call 2 here says how it was built instead.
- **Checks:** `live-round-check.ts` (new), the 31st runner self-check in `brain-checks.yml`; `round-fixture.ts` (new), the local "GitHub" moved out of `round-push-check.ts` and shared with it, not copied; rows in `live-run-check.ts`, `round-run-check.ts`, `round-push-check.ts`, `round-check.ts`, `dry-run.ts`.

**Departures from the brief, each said.**
- `roundWiring(env, take, seams)`: the run's input as `runInputFor` makes it, and the App's client, come in `seams`, so the self-check hands a client over another bare repository or with another `fetchMain`; the runner and bot ride in that input.
- `roundWiring` also refuses a read before the add (a clock behind Linear's) and no read token, up front.
- `roundPush` holds the window's end to the add it is handed (`step8End`), beside the digest: the digest ties the end to `run()`'s, this ties it to the window compared.
- `--execute --rework` doesn't re-read the ticket when step 0 reported its run, as `runTaken` does: the rule's reads come after step 0, and a round's ticket may carry the CI failure's relabel, which that check refuses.
- A lock released between `run()` and the push is a refusal, exit 2.

**Rows changed.** `round-run-check.ts`'s "a window starting at the round's read itself is taken" (2c-3b) can't hold once the window ends at an add after its start: now a window a millisecond long ending at the read is taken. Its "a window's start after the round's read" now refuses as a start not before its end. `round-check.ts`'s held reason reads "where its feedback's window ended can't be read".

**Corrected here.** 2c-3b's record says 2d threads `since` "from the rework verdict": 2d threads it from `readReworkTake`, the rule run over the one ticket, never `readRework`'s ranked verdicts.

**Not taken.** SMD-5328's wiring of the round into the tick, and what each end writes (the label, the comments, the claim's lease and stamp): `--execute --rework` prints them for a person. The one real round, the ticket's Verify, after the merge (call 4); any fix it needs is a 2d-2.

**Held.** On this branch off `main` 8e57a439e, Bun 1.5.0: `live-round-check.ts` new, 52 rows; `live-run-check.ts` 312 to 321; `round-run-check.ts` 139 to 144; `round-push-check.ts` 219 to 221; `round-check.ts` 84 to 90; `dry-run.ts` 410 to 414; `rework-check.ts` 195 and `report-check.ts` 295 unchanged; every runner self-check passing (31 of 31). `check-copies.ts` unchanged at 1,486 lines in 121 copies with the new files tracked; `check-unused.ts` passes.

**Mutants.** 46, on a copy outside the repository made by `git checkout-index`, each a one-place edit run against its check, a kill counted only by the row written for it; all 46 failed their own row. The window's end: written from `readAt` (`run.ts`), `lastReadAt` read from `readAt` (two checks), `null` read as absent, taken from `since`, the add entry's latest write or the clock (`roundTakeOf`), each `roundWiring` check dropped (the end, the read before the add), `roundStart`'s three new clauses, the digest without `windowEnd` (two checks), `roundPush`'s end-against-add check. The assembly: the publish's wiring, the read token, `fetchMain`, the empty HOME and HOME set to the user's, `mainNow` kept, a claim id handed to `run()`, the round object copied, the client on another bare repository, the lock unasked before `run()` or before the push, `held()` always true, a throw caught and an end written, a throw swallowed. `heldAfterStepZero`: each of its three exemptions dropped, and widened to the whole ticket, any report kind, any run's report, any record, and a record owing a step; `runRework` dropping `own`, and not asking the lock. The CLI: `--publish` beside `--rework`, no mode, no read token, a plan taking the execute path. `readReworkTake`: `reworkReasons` giving no run, the pair always the relabel's. `roundTodo`'s relabel line. Equivalent, so not run: `readReworkTake` reading the whole board's facts for the one ticket (its rule still judges that ticket alone, only reading more), and its check that the labels' add is the rule's (both are `labelProof`'s).
