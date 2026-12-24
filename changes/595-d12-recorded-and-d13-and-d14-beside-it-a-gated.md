# 595. D12 recorded, and D13 and D14 beside it: a gated near date is urgency in the blocker's score (SMD-4599)

**What changed.**

- `docs/priority.md`, "Weighing what an item gates":
  - a twelfth decision, D12, in the table, and a paragraph on where it came from;
  - D13 and D14, decided the same day: the lift becomes the default once its guards hold, and sizes are included. The practices table, the path and the note on the two golds follow;
  - the prototype finding about a derived date inside the score now names the two guards it showed (it stacked with the unblocks step; one added link bought it) and no longer calls the order itself a contradiction;
  - the path's fourth stage and the list of sentences to amend say what SMD-4599 builds and amends;
  - "Not decided here" names D12's guards where it asked whether a start-by time ever enters the score.
- `evals/priority-gates.ts`: the `date-or-level` case's `needs` names SMD-4599 where it named an open decision, and the header says the decision was made. A new registration, moved by `needs` alone.
- `evals/README.md`: the results table and the note on the two golds that differed.

**Why.** The gate cases recorded two golds that differed from the decisions made the same week. One was `date-or-level`: the maintainer put the blocker of a Medium ticket due the next day ahead of the blocker of an undated High, and the decided key reads the level before the date. Asked on 2026-11-29 how far a gated date should outrank a gated level, the maintainer chose urgency in the score, over a near date as an order key and over any date ahead of the level. The record and the eval still said the question was open.

**What it does not change.**

- No read. The agenda's order, the recorded orders and the baseline (1 of 7) are as they were.
- D2's key: the highest gated level, then the soonest gated date. The near date reaches the order ahead of it, through the score.
- Any default. D13 says when the lift goes on; it is still unbuilt and off. D14 says sizes are stated and read; nothing reads one yet.

**What it leaves for the build.** D12 revises "no score moves" and the Urgency row's one hop for this one term, and reaches search's blend and the weekly digest. The prototype showed two things it must guard: derived urgency plus the unblocks step read 3.5 beside a peer whose own due time was as near at 3.4, and a ticket linked into a dated chain after the date was stated took +0.4 at once.

**How it was verified.**

- `eval-priority-gates.ts --self-check`: 43 passed against the new registration.
- `eval-priority-gates.ts --seeded`: each case's order the recorded one, 1 of 7.
- `bunx tsc --noEmit` in `evals/`: clean.

**Review.**

| Pass | Finding | Fix | Caught by |
| --- | --- | --- | --- |
| 1 | The record said two things about which date becomes urgency: the D12 row a gated date, the path the start-by time. They differ behind more than one link. | D12 says it was decided for a ticket that directly blocks a dated one, and that further back the choice is open. The path and "Not decided here" follow. | cold-read |
| 1 | The sentence fixing the agenda's order still read "the item's own urgency", with nothing of a near date on what it blocks. | It names both. | cold-read |
| 1 | "A date far off lends nothing" overstated: it still orders two blockers that gate the same level. | "Lends no urgency", and what it still does. | cold-read |
| 1 | The changelog line named D12 alone. | It names all three. | cold-read |
| 1 | "Inside the key" held guards that are not part of the key, and the README's dated results carried later decisions with nothing to say the table still stands. | The heading reads "In the build"; the README says both were decided the day after and neither is built. | cold-read |
| 2 | The D12 row said it revises the Urgency row's "one hop only". As decided it is still one hop; what changes is that the date is read from the blocks link, not a hand-set reference. | The row says so, as the section's last paragraph already did. | cold-read |
