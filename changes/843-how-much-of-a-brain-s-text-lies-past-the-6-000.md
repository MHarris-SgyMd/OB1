# 843. How much of a brain's text lies past the 6,000 characters the pass shows its models, and what the writer does with 12,000 — measured on the canary; undecided by the test's rule, the cut stays (SMD-5565)

A measurement and its record: one page of prose and this file. No code changes, and the cut is as it was.

**What changed.** `docs/subject-anchored-claims.md`, under "Measured", has a section dated 2026-12-19, with two bullets under "Not decided here" and a line under "Related".

**Why.** The pass cuts each thought to its first 6,000 characters before a model reads it, and checks every quote against the cut text. After the canary's re-judge of version 5's 32 proposals (SMD-4446 PR 4) left 13 pairs with no part, the cut was one cause put forward for 5 of them, on this ticket as first filed. That was wrong, and the ticket and the page say so: version 5 proposed only where its stale quote was found in the cut text, so the statement it quoted is inside the cut in every one. What stayed open was the general question, which no stored quote can answer.

**What was found.**

- **The cut hides a fifth of the canary's text.** 591 of 5,456 thoughts are longer than it, and 21.1% of all characters lie past it: 9.2% of ticket rows' text, 53.3% of the change records', over 90% of research documents', and 0.7% of session summaries'.
- **A pair with a cut side gets a part as often as one without:** the writer named one on 23 of 65 such pairs and on 68 of the other 243.
- **With the cut at 12,000, 5 of the 65 pairs gained a passing part with a quote past 6,000,** the statement itself in 2.
- **The wider window changed what the writer names inside the cut.** Of the 24 parts that pass at 6,000, 11 still pass at 12,000. The other 13 were not named, and 15 others were, 10 of them inside the first 6,000 characters. Parts passing: 24 and 26.
- **The arm at 6,000 named the canary's own 43 parts on these pairs, typed alike,** so the writer is deterministic there and the differences are the window's.

**Held.** Nothing is asserted by a suite: no behaviour changed. The measures and the rule for reading them were written on the ticket before the run (its comment of 2026-12-19, "The test, fixed before it is run"). The harness asked the writer through the pass's own `partsMessages` and read the answers with its `parseParts`, `checkParts` and `partStands`, from two exports of main `605899f11` that differ in the one constant. Its plumbing was rehearsed against a stub server with three pairs whose expected counts were worked out by hand. The counts script was rehearsed the same way on a scratch brain. `scripts/check-consistency.ts` passes.

**Measured after.** Not applicable: nothing was changed to measure again.

**Not taken.**

- **A wider cut.** By the rule fixed before the run the result is undecided, and undecided keeps the cut. A wider window would be a new decide version, and its parts would need a reader's marks: this test counted parts and did not judge them.
- **The tier and the link step at a wider cut.** The 65 pairs had passed both at 6,000. What a wider window does to their answers on other pairs was not asked.
- **The run's texts.** The pairs and the writer's answers were copied to two files on the maintainer's machine for the run and removed after it. A record of counts and positions alone was kept.

**Follow-ups.** SMD-5567 (13 of the 32 pairs marked part hold none): one reading of a pair names about two thirds of the parts two readings name between them, which bears on it. A sighting on SMD-4442: where a thought is long, a named part ends with none recorded on 7 of 23 pairs, against 4 of 68.
