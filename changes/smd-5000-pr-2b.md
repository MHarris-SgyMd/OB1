---
type: changed
bump: minor
tickets: [SMD-5000]
migrations: []
---

## Changelog

The agent runner mirrors approvals onto the `agent-ready` label (SMD-5000 PR 2b). Each tick whose gates are open puts the label on a Backlog ticket whose approval the runner counts, and takes it off a Backlog ticket with none, the latter only once that ticket's own row and approvals, read again, still give none; ten tickets a tick at most, each write said in the tick's log, the first failure ending it for the tick. A ticket in another state, or handed back to a person, is left alone. The dry run says what a tick would mirror, writing nothing. The label still approves nothing: it shows on the board which tickets are approved for the runner.

## Record

The agent runner mirrors approvals onto agent-ready: PR 2b (SMD-5000)

PR 2b of SMD-5000, the last of its code. PR 1a (OB1 PR 1147) added the approval record, PR 1b (OB1 PR 1168) the server's operations, PR 2a (OB1 PR 1180) moved the runner's rule onto them. The ticket's Work asks that Linear mirror an approval so a person reading the board sees it, the label deciding nothing; the maintainer's pick of 2026-12-20 made it both ways, in a PR of its own. No migration.

**What changed.**
- **The mirror** (`mirror.ts`, new). `mirrorPlan` is pure, over the selection's own reads: a Backlog ticket on the board whose verdict passed the approval check, carrying neither `agent-ready` nor the hand-back label, is to be labelled; each labelled Backlog ticket the selection read with no approval that counts is to be unlabelled. `mirrorLabels` writes the plan, `MIRROR_TICKETS` (10) tickets a tick at most, each counted whether it wrote or not, the rest said to wait for the next tick; the first read or write that fails ends it for the tick. A ticket whose run records can't say is left out of the removals: no approval counts for it then, which says nothing of its approval. A removal reads the ticket again first (its row: still a Backlog ticket, labelled, not handed back) and its own approvals (`readTicketApprovals`), held to the approval check with the selection's last runs, since the listing could miss an approval written or replaced between its pages; an approval that counts on that read keeps the label.
- **The write** (`board.ts` `setReadyLabel`). The issue's labels read, then one write of the whole set with the label added or removed, its other labels kept; no write when it is already as asked. A failure is an answer, never a throw.
- **The read** (`approvals.ts` `readTicketApprovals`). One ticket's open approvals, the closed ones its read carries left out; any answer the runner doesn't read is a reason. `readApprovals` and it share their request helper (`brainGet`) and their words for a request that throws.
- **The tick** (`tick.ts`). The selection reads the labelled tickets (`listLabelled`; a read of them that fails is a note, `labelledNote`, the selection standing and nothing taken off), and once the approvals are read, before the claims check and any run, the mirror runs and each of its lines is said; a read or write that fails is said and left for the next tick, never the tick's end. The labelled read keeps the state named Backlog alone, as the mirror reads Backlog. It runs only when a tick's selection runs: with the gates closed, the board keeps its labels until they open.
- **The dry run** says what a tick would mirror, the dry run writing nothing.
- **Docs**: `docs/agent-runner.md` ("Choosing a ticket") and the runner's README (the labels, the tick).

**Limits.**
- Only Backlog tickets are mirrored. A ticket a person moved to Todo or In Progress keeps the label as it is, whatever its approvals; the runner's own move to In Progress puts the label on, and its hand-back takes it off.
- Removals wait behind additions within the ten tickets. A board with more than ten tickets to change takes more than one tick to settle.
- An approved ticket the runner won't take for another reason (assigned, delegated, blocked) carries the label: it says approved, not takeable.
- A label added by hand to an unapproved Backlog ticket comes off at the next tick: the label is the mirror's, not a person's word.
- Each label write moves the issue's Linear `updatedAt`, so board-sync copies the ticket again at its next pass (the text unchanged, the approval still matching). The `approve_ticket` advice to compare the copy's Linear time with Linear's may then wait one more pass.
- The write reads the issue's labels and writes the whole set, as `moveToInProgress` and `handBack` do: a label a person changes in the milliseconds between is lost. Linear's add and remove fields would close it; they are not used, unverified here.
- An add is written from the selection's listing, not read again: an approval withdrawn in between puts the label on for one tick.

**Tests.** `tick-check.ts`: the mirror's own section (the plan, each write as one whole set, a removal refused when the ticket's own approvals give one that counts, a ticket handed back on its own read left, approvals unreadable on that read said, a refused write said, the cap) and two whole ticks (one labelling an approved ticket, one going to unlabel a labelled ticket with no approval). `board-check.ts`: `setReadyLabel` on, off, already as asked, and failing. `dry-run.ts`: `readTicketApprovals`' answers and the dry run's mirror line. Eight mutants of the mirror, the write cap, the one-ticket read and the tick's wiring are each caught (one, the tick reading no labelled list, survived the first rows: the second whole-tick row catches it).

**Run against a real brain** (review pass 3, run-it, no finding). A throwaway copy of test-rest-sql's setup on a throwaway Postgres (migration 174, a real REST core): the mirror's own read, `readTicketApprovals` with the reader's key, and `approvalVerdict` over it as `mirrorLabels` builds the facts. A ticket never approved, and one board-sync never copied, each read as no approval (not as unreadable, which would stop the mirror every tick); an operator's approval read as one open, live and matching, and counted; withdrawn, it was left out; approved again, the ticket's history held two and the read gave the open one alone, counted; a key the brain doesn't take read as unreadable with its 401. 15 of 15. Not reached: Linear's side. The labelled read's new fields (`state { name }`, `labels(first: 50) { nodes { name } }`) are those board-sync's own Linear reads ask (db/sync-linear.ts, db/ingest-linear.ts), and the whole-set write is `moveToInProgress`'s.

**On CI's Linux** (review pass 4, no finding). Every agent-runner self-check CI runs, 25, in `oven/bun:1.4.3` with git added, as a user who is not root and the worktree read-only: each passed. The docs and this record read against the code said as it does. One nit left: with the labelled read failed, the dry run says so but not the labels a tick would still put on.

**Tidied while the files were open.** After the four passes: `mirror.ts`'s header and `approvals.ts`'s `lastRuns` docblock wrapped to the width of the rest; `readLabelled`'s filter of the state named Backlog and of tickets handed back is built once, outside its page loop. The transpiled code of `mirror.ts` and `approvals.ts` is byte for byte the same; `facts.ts`'s moved its filter, its rows unchanged and passing.

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Run records that can't say hold every ticket, so no approval counted, and the mirror planned and wrote the label off approved tickets, ten a tick, until the records were mended. | cold-read | A ticket whose records can't say is left out of the removals; a row, a mutant caught. |
| 1 | The tick's new labelled read threw on any Linear error inside the selection, failing the whole tick ("the selection failed") for a read that only feeds the mirror. | cold-read | Caught in the selection as `labelledNote`: the verdicts and the run stand, nothing is taken off, the tick says so; rows in the dry run and the tick, a mutant caught. |
| 1 | Only writes counted against the cap: a removal's three Linear reads and its brain read, a write that failed, and a rate-limited Linear were not, and a backlog-type state not named Backlog was read again every tick for ever. | cold-read | `MIRROR_TICKETS` counts each ticket worked on; the first failure ends the mirror for the tick; the labelled read keeps the state named Backlog alone. Rows and mutants for each. |
| 1 | The docs said the label shows which tickets the runner would take; it shows which are approved (an approved ticket assigned or blocked carries it). They said each tick mirrors, where a tick with its gates closed doesn't. | cold-read | Said as the code does, the dry run's line naming a tick with its gates open. |
| 1 | No row held the mirror's place (before the claims check and the candidates), the cap on removals, a records read that can't say, or a labelled read that fails. | cold-read | Rows for each; 14 mutants, each caught. |
| 1 | A comment said the tick reads no labelled list. | cold-read | Said as it now is. |
| 2 | A Backlog ticket the runner holds (its draft PR open, dragged back to Backlog by a person; or its move to In Progress owed) read as no approval, so the mirror took its label off; the rework rule then refused it as not labelled "as its publish left it", or read step 0's put-back as agent-ready added after agent-rework. | walkthrough | No removal from a ticket whose last run hasn't ended or whose PR is open; a row, a mutant caught. |
| 2 | A labelled ticket also handed back was planned for removal every tick, read again and left, spending the budget for no write, and the dry run said it would take the label off. | walkthrough | The labelled read leaves out tickets carrying the hand-back label; a row, a mutant caught. |
| 2 | Each label write moves Linear's `updatedAt`, and the whole-set write races a person's label edit; an add isn't read again. | walkthrough | Said in the limits above. |

