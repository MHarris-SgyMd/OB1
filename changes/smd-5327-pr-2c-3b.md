---
type: added
bump: minor
tickets: [SMD-5327]
migrations: []
---

## Changelog

The agent runner's rework round reads its PR's feedback again before renewing the claim: a PR approved by the maintainer, or closed and reopened, since `agent-rework` was added ends the round short with no push, and the rework rule holds such a PR at selection too; the feedback the round took, edited or withdrawn since, ends it before its push with the label kept, counted toward no cap (SMD-5327).

## Record

A rework round's reads before the renewal (SMD-5327)

PR 2c-3b of SMD-5327, the second of 2c-3's two (the maintainer's split, 2026-12-29). The design is `docs/agent-runner.md`, "Responding to review" ("Which ticket a tick takes", "Before the push", "The limits", "What a round leaves"), items 3 and 7 of "Decided by the maintainer, 2026-12-22", items 2, 5 and 6 of 2026-12-29, and the maintainer's four calls of 2026-12-30 with the runner's defaults, recorded as "Decided by the maintainer, 2026-12-30". No live run calls it yet: PR 2d's `live-run --rework` calls `roundPush`.

**What changed.**
- **`round-push.ts`:** the seam after step 8 and before the renewal now reads the PR's feedback again: one `readFeedback`, tried as step 8 is (3 tries, 30 s then 90 s). On that one answer, in turn: an answer of another PR, `step8End`; the PR not open, handed over, an act, in step 8's words (`precheck.ts` `prEndedReason`, now exported); a close or reopen since the add, or an approval by the maintainer since it, `short`; no `maintainerGithubLogin`, a read incomplete, a window's start or another time it can't place, `step8End`, not read again; the feedback the round took changed, `step8End`; else said in the round's notes, then the renewal. `RoundPushInput.round` (`Pick<RoundInput, "since" | "items">`), the very object `run()` is given. `ROUND_RETRIED_STEPS` 3 to 4.
- **`rework.ts`:** `PrEvent`; `PrFeedback.state` and `events`. The window factored out of `feedbackFor` (`maintainersFeedback`, `windowOf`, `withBody`, `unplaceable`), its answers unchanged. `actsSinceAdd` (a close or reopen after the add, by anyone; an approval after it by the maintainer's login, case aside, not the App's, by the review's current state, a hidden one counted). `takenFeedbackChanged` (the window read again, compared with the taken items). `reworkReasons` holds a ticket on `actsSinceAdd`'s reasons, after the PR's open check, and returns `since`, the window's start it read.
- **`rework-reads.ts`:** `FEEDBACK_QUERY` asks the PR's last 20 closes and reopens (`timelineItems`, `TIMELINE_EVENTS`); `mapFeedback` reads them into `events`, any other node unread, and the PR's `state`.
- **`round-run.ts`:** `RoundInput.since`; `roundStart` refuses one that isn't a time, or is after `readAt`. `run()` doesn't read it.
- **`report.ts`:** `RUN_MAX_MIN` 129 to 131 by its formula (`ROUND_PUSH_WAITS_MIN` 6 to 8).
- **Comments:** `record.ts` `ReworkRound.step8End`, `round-run.ts` `endRoundEntry`, `precheck.ts` `preRoundPushCheck`.
- **Docs:** "Responding to review" (built so far, the selection's PR bullet, "Before the push" and a 2c-3b paragraph, "The limits", the round that ends short), cut 5b's 2c-3b line, the new dated section; `scripts/agent-runner/README.md`'s 129 minutes to 131. Earlier dated sections unchanged: no line there is now false.
- **Checks:** `dry-run.ts` `QUERY_HASHES.feedback` and its three GraphQL fixtures (`timelineItems`); rows in `rework-check.ts`, `round-push-check.ts` (its stand-in GitHub answers GraphQL by default with the feedback the round took), `round-run-check.ts`, `dry-run.ts`; `report-check.ts`'s pin 129 to 131.

**Ends at the read.** Each writes the entry's end, then the round's record's outcome, as 2c-3a's ends do; nothing is renewed or pushed.

| End | Kind | Outcome | Label | Entry marked | Counted toward the cap |
| --- | --- | --- | --- | --- | --- |
| the read unread 3 times | `step8End` | env-failure | kept | `step8End` | no |
| an answer of another PR | `step8End` | env-failure | kept | `step8End` | no |
| the PR merged or closed | `handed-over` | handed-over | off | `acted` | yes |
| closed or reopened since the add | `short` | work-failure | off | none | yes (call 1) |
| approved by the maintainer since the add | `short` | work-failure | off | none | yes (call 1) |
| a time it can't place, no login, a read incomplete | `step8End` | env-failure | kept | `step8End` | no |
| a taken item edited or withdrawn, or one in the window untaken | `step8End` | env-failure | kept | `step8End` | no |
| nothing changed (new feedback after the add ignored, call 2) | on to the renewal | | | | |

**Departures from the brief, each said.**
- The comparison pairs items by identity (kind, author lowercased, time, file) first, then by body and edit time, a multiset each way: a whole-tuple multiset counted an edited item as both withdrawn and restored. An edit now counts once as changed, and an item restored to the window counts as untaken.
- The App's logins at the push are `input.bot` and the config's slug's, both: the selection's window left out the slug's.
- An answer naming another PR ends the round marked `step8End`, unretried: the brief had no such check.
- `roundStart` also refuses a `since` after `readAt`, the brief's second clause, with a row and a boundary row (a window starting at the read itself is taken).
- `PrFeedback.state` added, so the hand-over says merged or closed as step 8 does.
- `last: 20` closes and reopens are enough, with no page flag: the read takes the latest, so any after the add are among them unless all twenty are.

**A row changed.** `rework-check.ts`'s "an approving review with an empty body in the span holds nothing" (PR 2b review pass 5) now holds its ticket: its fixture's approval is the maintainer's, after the add, which the maintainer's call 3 of 2026-12-30 ("Hold at selection too") holds at selection. Its review is now `COMMENTED`, so the row keeps its point (an empty-bodied review in the fold span holds nothing as fold feedback); the approval's hold has rows of its own. No other existing row changed its verdict.

**Not taken.** Threading `since` from the rework verdict into 2d's assembly, and 2d recording the add's time as the round's `readAt` (call 4, so the next window starts at the add; SMD-5551), are PR 2d's. What each end writes on the ticket, the PR and the claim is SMD-5328's.

**Held.** On this branch off `main` b33854156, Bun 1.5.0: `rework-check.ts` 126 to 151; `round-push-check.ts` 142 to 161 (its order row now `step8,feedback,brain,renew,fetchMain,pushRound`); `round-run-check.ts` 132 to 135; `dry-run.ts` 407 to 410; `report-check.ts` 295, its pin moved; every other runner self-check unchanged and passing (30 of 30). `check-copies.ts` unchanged at 1,486 lines in 121 copies; `check-unused.ts` and `check-consistency.ts` pass.

**Mutants.** 41, on copies outside the repository made by `git checkout-index`, each a one-place edit run against its check, a kill counted only by the row written for it: the events' mapping (a kind dropped or swapped, the actor's check, the query's item type); each clause of `actsSinceAdd` (the add's boundary, the login, the App, the state, hidden, each unplaceable time, the events' filter); `takenFeedbackChanged`'s words (HTML in, edit time out), identity (line in, author's case), window (no upper bound), multiset (as a set), the untaken count and its unplaceable time; the selection's hold and its `since`; at the push, the order of the acts and the compare, the open check, merged's words, the read's tries, each `step8End` check (incomplete, the window's start, another PR, an act's time, an item's time), `untaken` dropped, each end's kind, the events not read, the note, the retried steps; `roundStart`'s two clauses and their boundary. All 41 failed their own row. Three were first misread: two written as a syntax error (the check never ran), rewritten; one killed only by its section throwing, whose row now catches the throw.
