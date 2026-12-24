# 829. The agenda's and plan_context's claimed-neighbour note leaves out a claim two links away through a settled ticket (SMD-5415)

PR 2 of SMD-5415. PR 1 (OB1 PR 1149) narrowed the agent runner's selection.

**What changed.**

- **The note** (`server-portable/core/neighbours.ts` `neighboursOf`). The maintainer decided on 2026-12-18 that the agenda's and `plan_context`'s note narrows too: it keeps the claimed neighbours one link away alone. `neighboursOf`, the note's read, groups only the neighbours whose `via` is null. A settled ticket that many tickets relate to made each a neighbour of all the others, so one claim near it put a note on every ticket around it.
- **What stays.** `claimed_neighbours` (`GET /v1/claims/neighbours`) calls `groupNeighbours` on the whole read and still lists a neighbour two links away, for the agent runner, whose brief names it as work next door. The store's read (`store.claimedNeighbours`) is unchanged; so are the note's shape (`via` is null in it now), its order, its budget and its words.
- **The descriptions.** The agenda tool's description, `claimed_neighbours`' and `server-portable/README.md` say the note's reach and the tool's apart; `rest-client/openapi.json` and `schema.d.ts` are regenerated from them.

**Why.** The note reads the same neighbours as the runner's rule. On 2026-12-16, five of the six claims holding the runner's two free tickets were reached through a settled ticket (SMD-5415's table). A note holds nothing, so it could have stayed as wide; the maintainer decided it narrows with the rule.

**Held.**

- `test-server.ts` [37c]: the note's read over a store answer with a neighbour two links away through a settled ticket leaves it out, on the agenda's value and in its words. Of three neighbours one link away, the two holding a lapsed claim come first, and the board keeps one and counts the two it cuts, one of them holding a lapsed claim. The words and the board's budget for a value that holds a neighbour two links away, built from `claimed_neighbours`' grouping: a lapsed claim counted behind live ones said brings the hint, and none counted brings none (review pass 1).
- `test-server.ts` [37d]: over the same answer, `claimed_neighbours` lists the neighbour two links away and the note's read does not; and it lists a live claim on the parent, one link away, ahead of a lapsed one two links away (review pass 1).
- `test-rest-sql.ts` [17c], on real Postgres, through REST and MCP: the measured case (a ticket related to a Done one, which a claimed ticket also relates to) is no note on the agenda's row or `plan_context`'s board line, while `claimed_neighbours` names it; a claimed ticket one link away is named on both; the agenda's order is the same with the note and without.
- Six mutants, each caught by the rows above:
  - the note's filter dropped (test-server [37c] and test-rest-sql [17c]), or inverted ([37c]);
  - the filter moved into `groupNeighbours`, where `claimed_neighbours` loses the neighbour two links away (test-server [37d], test-rest-sql [17d]);
  - `groupNeighbours`' order put back to review pass 2's lapsed-first-however-far ([37d], [37c]);
  - the hint not brought by a lapsed claim among those counted (`render.ts`, [37c]);
  - the board's count of cut neighbours holding a lapsed claim dropped (`plan.ts`, [37c]).
  The last three were run against the rows as first committed too: the order's and the hint's survived, which review pass 1 found.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | No row held `claimed_neighbours`' order, a live claim one link away ahead of a lapsed one two links away: its one row was the note's, which this PR rebuilt on neighbours one link away. | cold-read | A [37d] row holds it against the operation. |
| 1 | The row for a lapsed claim counted behind live ones said no longer tested its label: through the note, every neighbour is one link away and a lapsed one is said first, so the counted ones' hint was unreachable. | cold-read | The words and the board's budget are held on values built from `claimed_neighbours`' grouping. |

Also from the pass: `store.ts`'s and `plan.ts`'s comments and `plan_context`'s description no longer say the note's neighbours come nearest first.

**Not taken.**

- **A read of one link for the note.** The store still walks two links for the note's read, and the note drops them after. A read that walked one link for the note would cost less on a board with many links (SMD-5120), but it is a second form of the store's SQL, for a saving not measured: a reviewer's probe beside a settled ticket of 3,000 links measured only the walk ruling that ticket out, past its 20-link cap (`store.ts` `NEIGHBOUR_HUB_LINKS`). A read past its deadline is said as "out of the read's time", which does not say that part of that time went on the walk two links away, whose neighbours the note drops.
- **The largest shape's budget row** (`test-server.ts`, plan_context's budget). Its five claimed neighbours are two links away, which the note no longer holds, through a `via` relation (`original`) the store's two-hop walk never makes. The row is unchanged, so `server-portable/README.md`'s "about 62,600 for the largest shape tested" is now an upper bound.
