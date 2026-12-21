---
type: changed
bump: minor
tickets: [SMD-5000]
migrations: []
---

## Changelog

The agent runner mirrors approvals onto the `agent-ready` label (SMD-5000 PR 2b). Each tick puts the label on a Backlog ticket whose approval the runner counts, and takes it off a Backlog ticket with none, the latter only once that ticket's own row and approvals, read again, still give none; ten label writes a tick at most, each said in the tick's log. A ticket in another state, or handed back to a person, is left alone. The dry run says what a tick would mirror, writing nothing. The label still approves nothing: it shows on the board which tickets the runner would take.

## Record

The agent runner mirrors approvals onto agent-ready: PR 2b (SMD-5000)

PR 2b of SMD-5000, the last of its code. PR 1a (OB1 PR 1147) added the approval record, PR 1b (OB1 PR 1168) the server's operations, PR 2a (OB1 PR 1180) moved the runner's rule onto them. The ticket's Work asks that Linear mirror an approval so a person reading the board sees it, the label deciding nothing; the maintainer's pick of 2026-12-20 made it both ways, in a PR of its own. No migration.

**What changed.**
- **The mirror** (`mirror.ts`, new). `mirrorPlan` is pure, over the selection's own reads: a Backlog ticket on the board whose verdict passed the approval check, carrying neither `agent-ready` nor the hand-back label, is to be labelled; each labelled Backlog ticket the selection read with no approval that counts is to be unlabelled. `mirrorLabels` writes the plan, `MIRROR_WRITES` (10) writes a tick at most, the rest said to wait for the next tick. A removal reads the ticket again first (its row: still a Backlog ticket, labelled, not handed back) and its own approvals (`readTicketApprovals`), held to the approval check with the selection's last runs, since the listing could miss an approval written or replaced between its pages; an approval that counts on that read keeps the label.
- **The write** (`board.ts` `setReadyLabel`). The issue's labels read, then one write of the whole set with the label added or removed, its other labels kept; no write when it is already as asked. A failure is an answer, never a throw.
- **The read** (`approvals.ts` `readTicketApprovals`). One ticket's open approvals, the closed ones its read carries left out; any answer the runner doesn't read is a reason. `readApprovals` and it share their request helper (`brainGet`) and their words for a request that throws.
- **The tick** (`tick.ts`). The selection reads the labelled tickets (`listLabelled`), and once the approvals are read, before any run, the mirror runs and each of its lines is said; a read or write that fails is said and left for the next tick, never the tick's end. It runs only when a tick's selection runs: with the gates closed, the board keeps its labels until they open.
- **The dry run** says what a tick would mirror, the dry run writing nothing.
- **Docs**: `docs/agent-runner.md` ("Choosing a ticket") and the runner's README (the labels, the tick).

**Limits.**
- Only Backlog tickets are mirrored. A ticket a person moved to Todo or In Progress keeps the label as it is, whatever its approvals; the runner's own move to In Progress puts the label on, and its hand-back takes it off.
- Removals wait behind additions within the ten writes. A board with more than ten tickets to change takes more than one tick to settle.
- A label added by hand to an unapproved Backlog ticket comes off at the next tick: the label is the mirror's, not a person's word.

**Tests.** `tick-check.ts`: the mirror's own section (the plan, each write as one whole set, a removal refused when the ticket's own approvals give one that counts, a ticket handed back on its own read left, approvals unreadable on that read said, a refused write said, the cap) and two whole ticks (one labelling an approved ticket, one going to unlabel a labelled ticket with no approval). `board-check.ts`: `setReadyLabel` on, off, already as asked, and failing. `dry-run.ts`: `readTicketApprovals`' answers and the dry run's mirror line. Eight mutants of the mirror, the write cap, the one-ticket read and the tick's wiring are each caught (one, the tick reading no labelled list, survived the first rows: the second whole-tick row catches it).
