---
type: changed
bump: patch
tickets: [SMD-5137]
migrations: []
---

## Changelog

The agent runner reads a ticket's claimed neighbours again once it has claimed it (SMD-5137): a live claim that landed next door since the selection releases the claim before anything moves, and the tick goes on to its next candidate. The worker's brief names each lapsed claim next door, or says the check couldn't run.

## Record

The agent runner's read after its claim, and the work next door in the brief, in PR 3b of four (SMD-5137)

PR 3a (OB1 PR 1066) gave the selection its neighbour check. Its review pass 2 found the gap this PR closes: the tick reads the neighbours once, at the selection, and when another key's claim on its first candidate sends it to the next, it runs that one with no fresh read, though the new claim may sit next door. The maintainer's split of 2026-12-13 gave this PR the brief's part.

**What changed in PR 3b.**
- **The read after the claim** (`live.ts`): once the claim holds the ticket, and the brain hasn't said it closed, the runner reads its neighbours again (facts.ts `readNeighbours`) and applies the selection's rule (select.ts `neighbourVerdict`, now the rule on one answer, which `neighbourReasons` wraps). A live claim next door, or a ticket the brain no longer holds, releases the claim before the move to In Progress, nothing moved on the board, and ends the run at a new stage, `neighbour`. The release's reason names no other session's holder or words.
- **The tick** goes on to its next candidate after `neighbour`, as after a closed ticket; `live-run.ts --execute` exits 0 for it.
- **The brief** (`brief.ts` `briefNeighbours`, a `# Work next door` section): each lapsed claim never released on a neighbour, in the runner's words built from checked fields alone (the neighbour's key, how it stands, the holder's key name when it is one, the lease's end when it reads as a time), never a claim's piece or label, another session's free text; and a word to keep clear of that work or stop and say why. A check that couldn't run is said, with why. Nothing next door, no section, and the brief as before. `run.ts` carries the read to the brief.
- **The docs:** `docs/agent-runner.md`'s step 3 and "The brief", and the runner's README.

**Why.** The selection's read can be minutes old by the claim, and the tick moves on to a candidate next door to a claim another key just made. And a worker told nothing of a lapsed claim next door works over code another session may come back to.

**Held.**
- **`scripts/agent-runner/live-check.ts`, "the neighbours read again after the claim":** a live claim next door, and a ticket the brain no longer holds, each claimed and released without running, nothing moved, in the order brain, claim, brain, neighbours, release, the release naming no holder or piece; a lapsed claim next door handed to the run in the runner's words, never the piece or label; nothing next door, nothing to say; a read that can't run, the run going on with the reason.
- **`scripts/agent-runner/brief-check.ts`, "the work next door":** lapsed claims listed and live ones never; one and two links worded; a holder's name of other characters not shown; a lease end that can't be read left out; never a piece; the section before what the session may do; a check that couldn't run said; nothing, no section and the brief as before.
- **`scripts/agent-runner/tick-check.ts`:** a `neighbour` stage sends the tick to its next candidate. **`live-run-check.ts`:** it exits 0.
- **Mutants:** twelve, each failing its self-check: the read after the claim not made, or its verdict ignored; the brief not handed the read; the release's reason naming the holder (live-check); a claim's piece shown, a holder's name unchecked, a live claim listed, the section dropped, a check that couldn't run unsaid, a lease end that can't be read shown (brief-check); the tick ending at `neighbour` (tick-check); `--execute` exiting 1 for it (live-run).
- **Suites:** the 18 runner self-checks CI runs (live-check 181 rows, brief-check 58, tick-check 116, live-run 232), the scripts typecheck and the consistency checker pass.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|

**Not taken.**
- A neighbour claimed during the run itself, after this read: the publish's re-check doesn't ask the neighbours (PR 3a's Not taken). The run started clear.
- A lapsed claim next door is named, not looked up: the worker has no network, and the runner doesn't fetch the neighbour's branch or PRs for it.
