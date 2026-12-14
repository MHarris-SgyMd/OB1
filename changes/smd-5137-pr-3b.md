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
- **The read after the claim** (`live.ts`): once the claim holds the ticket, and the brain hasn't said it closed, the runner reads its neighbours again (facts.ts `readNeighbours`) and applies the selection's rule (select.ts `neighbourVerdict`, now the rule on one answer, which `neighbourReasons` wraps). A live claim next door, or a ticket the brain no longer holds, releases the claim before the move to In Progress, nothing moved on the board, and ends the run at a new stage, `neighbour`. The release's reason, in the brain's history, is one sentence that fits every cause and names no other session's holder or words. A release whose claim the brain had already ended some other way is said in a note (claims.ts `releaseOf`), as the run-errored path reads one. A check that couldn't run is the run's note, as at the selection.
- **The tick** goes on to its next candidate after `neighbour`, as after a closed ticket, once the release landed; a release left owed ends the tick, since the runner's own claim, still live, would hold a next candidate next door to it, and so does one owed for a ticket the brain records closed. `live-run.ts --execute` exits 0 for it, and says its outcome as not run.
- **The brief** (`brief.ts` `briefNeighbours`, a `# Work next door` section): each lapsed claim never released on a neighbour, in the runner's words built from checked fields alone (the neighbour's key, how it stands in the runner's words, a relation it doesn't know said as linked to, the holder's key name when it is one, the lease's end when it reads as a time), ten at most and the rest counted, never a claim's piece or label, another session's free text; said as work that may be paused elsewhere or finished and never released, which the worker can't see; it stops and says why only where the ticket's own text reaches into one. A check that couldn't run is said as such, its reason left to the run's notes: the reason can hold the brain's URL and fields of its answer. Nothing next door, no section, and the brief as before. `run.ts` carries the read to the brief.
- **The docs:** `docs/agent-runner.md`'s step 3 and "The brief", and the runner's README.

**Why.** The selection's read can be minutes old by the claim, and the tick moves on to a candidate next door to a claim another key just made. And a worker told nothing of a lapsed claim next door works over code another session may come back to.

**Held.**
- **`scripts/agent-runner/live-check.ts`, "the neighbours read again after the claim":** a live claim next door, and a ticket the brain no longer holds, each claimed and released without running, nothing moved, in the order brain, claim, brain, neighbours, release, the release naming no holder or piece; a lapsed claim next door handed to the run in the runner's words, never the piece or label; nothing next door, nothing to say; a read that can't run, the run going on, its reason the run's note; the release's reason fitting each cause; a claim already ended elsewhere said in a note, its token gone.
- **`scripts/agent-runner/brief-check.ts`, "the work next door":** lapsed claims listed and live ones never; one and two links worded; a holder's name of other characters not shown; a lease end that can't be read left out; never a piece; the section before what the session may do; a check that couldn't run said, its reason never quoted (no URL, no field of the brain's answer); a relation word the rule doesn't know, one on Object's prototype among them, said as linked to; ten listed at most, the rest counted; nothing, no section and the brief as before.
- **`scripts/agent-runner/tick-check.ts`:** a `neighbour` stage sends the tick to its next candidate; one whose release is owed ends the tick, and so does a closed ticket's; the closing line names it. **`live-run-check.ts`:** it exits 0, and its outcome is said as not run.
- **Mutants:** twenty-one, each failing its self-check: the read after the claim not made, or its verdict ignored; the brief not handed the read; the release's reason naming the holder (live-check); a claim's piece shown, a holder's name unchecked, a live claim listed, the section dropped, a check that couldn't run unsaid, a lease end that can't be read shown (brief-check); the tick ending at `neighbour` (tick-check); `--execute` exiting 1 for it (live-run); and from review pass 1, the note unlogged (live-check), an owed release going on (tick-check), and a prototype word read through (brief-check); and from review pass 2, an ended release unsaid (live-check), a closed ticket's owed release going on (tick-check), the brief's relation words unchecked, its list unbounded (brief-check), and a stage that ran nothing said as the gate passed (live-run); and from review pass 3, the `claim` stage said as the gate passed (live-run).
- **Suites:** the 18 runner self-checks CI runs (live-check 182 rows, brief-check 60, tick-check 118, live-run 233), the scripts typecheck and the consistency checker pass.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The brief quoted why the check couldn't run, a reason holding the brain's URL and raw fields of its answer (`tier`, a rate-limit hold's `until`), in the runner's own voice outside the data fence | cold-read, walkthrough | A fixed sentence; the reason goes to the run's notes |
| 1 | A read after the claim that couldn't run was said in the brief alone, never in the run's notes or the tick's log | cold-read, walkthrough | The run's note |
| 1 | The release's reason said "a claimed neighbour" whatever the cause, `known` false or null among them | cold-read, walkthrough | A reason that fits each cause |
| 1 | A release left owed: the tick said "released" and went on, so the runner's own claim, still live, could release a next candidate next door to it, every tick until step 0 settled it; the tick's closing line left the new stage out | cold-read, walkthrough | An owed release ends the tick, said as owed; the closing line names it |
| 1 | The brief asked the worker to keep clear of code it can't see, and called every lapsed claim paused work, though one may be finished and never released | cold-read, walkthrough | Said as unseen, paused or finished; it stops only where the ticket's own text reaches into one |
| 1 | A relation word naming something on Object's prototype (`constructor`) printed Object's source; a hidden-character test on a time the runner prints itself could decide nothing | walkthrough | `Object.hasOwn`; the test out |
| 2 | A relation word the rule doesn't know reached the brief as the brain gave it | walkthrough | Said as linked to in the brief; the dry run still says it as it came |
| 2 | A release whose claim the brain had already ended was counted owed, and the tick stopped for a claim no longer live | cold-read, walkthrough | Read with `releaseOf`; undone in pass 3 as a fix, kept as a note |
| 2 | A closed ticket's release left owed still sent the tick on, where this PR's read after the claim would release a next candidate next door for the runner's own live claim | cold-read, walkthrough | Ends the tick, as for `neighbour` |
| 2 | `--execute` said "outcome gate passed" for a ticket released without running; the docs named two of the four causes that release one; the brief's list had no bound | cold-read | "not run"; all four named; ten at most, the rest counted |
| 3 | Pass 2's premise was wrong: the brain's release never answers 409 `CLAIM_RELEASED` (renew and the waiting stamp alone do, migration 115); an already-ended claim comes back `already_released`, which settleRelease already counted released, its token deleted. Its case passed under the old code but for the note | cold-read | The comment and this record say it adds a note |
| 3 | `--execute` still said "outcome gate passed" at the `claim` stage, where nothing ran; pass 2's docblock went in above `exitOf`'s, leaving `exitOf` with none | walkthrough | "not run" there too; each its own docblock |

**Tidied while the files were open.** Three comments brought to the code as the passes left it, one of them said once where it was said twice.

**Not taken.**
- The `neighbour` stage's detail, which the tick's log and `--execute` print, carries the neighbour claim's holder and piece (review pass 2): those logs are the operator's, and the selection's dry run already prints claims' pieces and labels, escaped. The release's reason and the brief, which others read, carry neither.
- A neighbour claimed during the run itself, after this read: the publish's re-check doesn't ask the neighbours (PR 3a's Not taken). The run started clear.
- A lapsed claim next door is named, not looked up: the worker has no network, and the runner doesn't fetch the neighbour's branch or PRs for it.
