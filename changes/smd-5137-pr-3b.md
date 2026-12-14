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
- **The read after the claim** (`live.ts`): once the claim holds the ticket, and the brain hasn't said it closed, the runner reads its neighbours again (facts.ts `readNeighbours`) and applies the selection's rule (select.ts `neighbourVerdict`, now the rule on one answer, which `neighbourReasons` wraps). A live claim next door, or a ticket the brain no longer holds, releases the claim before the move to In Progress, nothing moved on the board, and ends the run at a new stage, `neighbour`. The release's reason, in the brain's history, fits each cause and names no other session's holder or words. A check that couldn't run is the run's note, as at the selection.
- **The tick** goes on to its next candidate after `neighbour`, as after a closed ticket, once the release landed; a release left owed ends the tick, since the runner's own claim, still live, would hold a next candidate next door to it. `live-run.ts --execute` exits 0 for it.
- **The brief** (`brief.ts` `briefNeighbours`, a `# Work next door` section): each lapsed claim never released on a neighbour, in the runner's words built from checked fields alone (the neighbour's key, how it stands, the holder's key name when it is one, the lease's end when it reads as a time), never a claim's piece or label, another session's free text; said as work that may be paused elsewhere or finished and never released, which the worker can't see; it stops and says why only where the ticket's own text reaches into one. A check that couldn't run is said as such, its reason left to the run's notes: the reason can hold the brain's URL and fields of its answer. Nothing next door, no section, and the brief as before. `run.ts` carries the read to the brief.
- **The docs:** `docs/agent-runner.md`'s step 3 and "The brief", and the runner's README.

**Why.** The selection's read can be minutes old by the claim, and the tick moves on to a candidate next door to a claim another key just made. And a worker told nothing of a lapsed claim next door works over code another session may come back to.

**Held.**
- **`scripts/agent-runner/live-check.ts`, "the neighbours read again after the claim":** a live claim next door, and a ticket the brain no longer holds, each claimed and released without running, nothing moved, in the order brain, claim, brain, neighbours, release, the release naming no holder or piece; a lapsed claim next door handed to the run in the runner's words, never the piece or label; nothing next door, nothing to say; a read that can't run, the run going on, its reason the run's note; the release's reason fitting each cause.
- **`scripts/agent-runner/brief-check.ts`, "the work next door":** lapsed claims listed and live ones never; one and two links worded; a holder's name of other characters not shown; a lease end that can't be read left out; never a piece; the section before what the session may do; a check that couldn't run said, its reason never quoted (no URL, no field of the brain's answer); a relation word on Object's prototype said as it came; nothing, no section and the brief as before.
- **`scripts/agent-runner/tick-check.ts`:** a `neighbour` stage sends the tick to its next candidate; one whose release is owed ends the tick; the closing line names it. **`live-run-check.ts`:** it exits 0.
- **Mutants:** fifteen, each failing its self-check: the read after the claim not made, or its verdict ignored; the brief not handed the read; the release's reason naming the holder (live-check); a claim's piece shown, a holder's name unchecked, a live claim listed, the section dropped, a check that couldn't run unsaid, a lease end that can't be read shown (brief-check); the tick ending at `neighbour` (tick-check); `--execute` exiting 1 for it (live-run); and from review pass 1, the note unlogged (live-check), an owed release going on (tick-check), and a prototype word read through (brief-check).
- **Suites:** the 18 runner self-checks CI runs (live-check 181 rows, brief-check 59, tick-check 117, live-run 232), the scripts typecheck and the consistency checker pass.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The brief quoted why the check couldn't run, a reason holding the brain's URL and raw fields of its answer (`tier`, a rate-limit hold's `until`), in the runner's own voice outside the data fence | cold-read, walkthrough | A fixed sentence; the reason goes to the run's notes |
| 1 | A read after the claim that couldn't run was said in the brief alone, never in the run's notes or the tick's log | cold-read, walkthrough | The run's note |
| 1 | The release's reason said "a claimed neighbour" whatever the cause, `known` false or null among them | cold-read, walkthrough | A reason that fits each cause |
| 1 | A release left owed: the tick said "released" and went on, so the runner's own claim, still live, could release a next candidate next door to it, every tick until step 0 settled it; the tick's closing line left the new stage out | cold-read, walkthrough | An owed release ends the tick, said as owed; the closing line names it |
| 1 | The brief asked the worker to keep clear of code it can't see, and called every lapsed claim paused work, though one may be finished and never released | cold-read, walkthrough | Said as unseen, paused or finished; it stops only where the ticket's own text reaches into one |
| 1 | A relation word naming something on Object's prototype (`constructor`) printed Object's source; a hidden-character test on a time the runner prints itself could decide nothing | walkthrough | `Object.hasOwn`; the test out |

**Not taken.**
- A neighbour claimed during the run itself, after this read: the publish's re-check doesn't ask the neighbours (PR 3a's Not taken). The run started clear.
- A lapsed claim next door is named, not looked up: the worker has no network, and the runner doesn't fetch the neighbour's branch or PRs for it.
