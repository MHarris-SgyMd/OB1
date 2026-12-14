# 594. Gate cases beside the "what matters now" eval: four small boards, the operator's order, and main's order recorded (SMD-4589)

**What changed.**

- `evals/priority-gates.ts`, new, pure:
  - four cases, each a board of its own and an order over the tickets that can be started, written as tiers;
  - a registration hash over the cases: what each states of its tickets, its statements, its gold and what a read needs to meet it;
  - the score: of the pairs a gold orders, how many a read lists in that order, with a ticket left out behind every one listed;
  - `RECORDED`, the agenda's order of each case on main, and the drift check against it.
- `evals/eval-priority-gates.ts`, new:
  - `--self-check`: the cases against their registration, what makes a set of cases unsound, the score on hand-known orders, the record against the cases. 43 assertions, no database.
  - `--seeded`: plants every case's board as board-sync would (`priority.ts`'s `plantRows` and `plantFacts`), adds the operator's statements, reads the agenda once through the store, and fails when a ticket a gold orders cannot be started, a blocked ticket is listed as startable, a statement did not take, or a case's order differs from the record.
- `evals/priority.ts`: `board` is exported. It sits outside the registered section and no item moved, so SMD-3662's registration is unchanged (`eval-priority.ts --self-check` passes).
- `db/ci-parity.sh` and `.github/workflows/brain-checks.yml`: the self-check and the seeded run, beside the priority eval's.
- `evals/README.md`: a section with the cases, the score, the record and the results.
- `docs/priority.md`: the sentence that said the eval would gain such prompts now names the cases, says their order on main is recorded, and points at `evals/README.md` for the dated results. It also says where two golds differ from the decisions above it.

**Why.** The agenda counts what an item unblocks. `docs/priority.md` decided how it should weigh it, and the tickets that build each part say no default changes without a number. The seven prompts of SMD-3662's eval hold one on blocking and none whose gold turns on what a ticket blocks. These cases are that number, taken before anything is built.

**The gold.** The maintainer's, asked on 2026-11-28 one case at a time, with no rule in view and no recommendation:

| Case | The board | The gold |
| --- | --- | --- |
| `same-level` | Three Highs. A blocks three Mediums; B and C each block one High | B and C, then A |
| `low-to-critical` | A Low is the only blocker of a Critical; a High and a Medium block nothing | The Low, then the High and the Medium |
| `true-and-soft-link` | Three Mediums. T gates a High; F is linked to a High only as "nice to do first"; N blocks nothing | T, then F and N |
| `date-or-level` | Two Mediums. P blocks a Medium due tomorrow; Q blocks an undated High | P, then Q |

**Measured.** On a throwaway Postgres at migration 155, 2026-11-28:

| Case | Pairs | The agenda's order |
| --- | --- | --- |
| `same-level` | 0 of 2 | A, B, C |
| `low-to-critical` | 0 of 2 | High, Medium, Low |
| `true-and-soft-link` | 1 of 2 | F, T, N |
| `date-or-level` | 0 of 1 | Q, P |

1 of 7. The orders were predicted from the weights before the run and came out as predicted.

**Where the gold and the decisions differ.** Two golds disagree with what `docs/priority.md` decided the same week. The eval keeps the gold; the record says so, and the choice is the maintainer's.

- `date-or-level`: the gold puts the blocker of a ticket due tomorrow first. The decided key reads the gated level before the gated date, which gives the other order.
- `low-to-critical`: the gold puts the Low first. Only the lift gives that, and it is decided as a weight that is off by default.

**What it does not show.**

- The cases are four, and each pair is one judgement. They say which way a read moves, not by how much it helps on a real board.
- `true-and-soft-link` seeds both links the same way: nothing can state a soft link yet, so no read can meet it.
- Where the gold orders two tickets the agenda ties, the gold's first holds the later key, so the tie-break cannot give the gold its order. A read that reversed the key order would score those pairs for no good reason; the self-check pins the key order, and a reviewer reads a gain against the tickets' facts.

**How it was verified.**

- `eval-priority-gates.ts --self-check`: 43 passed.
- `eval-priority-gates.ts --seeded`: every ticket a gold orders startable, every other blocked, both statements read back, each order the recorded one.
- With `RECORDED` emptied, the seeded run failed and named all four cases.
- With the operator's statements skipped, the seeded run failed on both: the Critical ticket read level 4, and the dated one carried no due time.
- `bunx tsc --noEmit` in `evals/`: clean.
- `eval-priority.ts --self-check`: passes, the registered corpus unchanged.

**Review.**

| Pass | Finding | Fix | Caught by |
| --- | --- | --- | --- |
| 1 | `low-to-critical`'s gold ordered the High over the Medium, a pair the operator was never asked. It was the one pair main got right in that case, so the baseline read 2 of 8. | The High and the Medium share a tier. The baseline is 1 of 7. A self-check row pins the gold to what was answered. | cold-read |
| 1 | Two self-check rows pinned the record's score, so a PR recording a new order would have had to edit them, where the docs said it replaces one line. | The record's score is computed. The self-check asks that it covers every pair, and that the gold's own order and its reverse score all and none. | cold-read |
| 1 | The table named what two cases need and left the other two bare, as if a read could meet them today. | Every case carries `needs`: a ticket, or the decision it turns on. It is registered. | cold-read |
| 1 | The baseline's figure was written in the rules file's comment and in `docs/priority.md`, where nothing checks it. | Both now point at the record. The dated results stay in `evals/README.md`, and here. | cold-read |
| 1 | The registration hashed every field `priority.ts`'s helper gives a Linear issue, so a field that helper gained would have moved it with no case changed. | An item is registered by what the case states of it. Two rows show a field outside that moves nothing and a stated priority does. | cold-read |
| 2 | `true-and-soft-link` named SMD-4595 as what it needs. A mark alone leaves the two tickets tied and the key order unchanged; it needs the key as well. `date-or-level` named its decision and not the ticket that builds after it. | Each case's `needs` names every ticket and any decision. A new registration. | cold-read |
| 2 | Which tickets can be started was read from an item's `facts`, a copy of the issue's links that the registration no longer covers. | It is read from the issue's own links, and the helper states no link in `facts`. | cold-read |
| 2 | The table printed a `first` column that nothing recorded or checked. | The score is the pairs alone; the column and the field are gone. | cold-read |
| 2 | A header line ran past its wrap, and `docs/priority.md` read "Main's agenda's order". | Rewrapped; reworded. | cold-read |
| 3 | This record said `docs/priority.md` "names the cases and their result"; since pass 1 it points at the README and holds no figure. | The line says what the sentence does now. | cold-read |
| 3 | The rules file's header listed what moves the registration and left out what a case needs, registered since pass 1; one of its lines was left short by pass 2. | Both corrected. | cold-read |
