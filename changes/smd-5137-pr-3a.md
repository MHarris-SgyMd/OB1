---
type: changed
bump: patch
tickets: [SMD-5137]
migrations: []
---

## Changelog

The agent runner no longer takes a ticket whose neighbour is under a live claim (SMD-5137): its selection asks the stable brain's `claimed_neighbours` for each candidate and skips a ticket with a live claim one link away, or two through a settled ticket, or one the brain holds no row for. A check that can't run holds nothing, and the dry run says so.

## Record

The agent runner's neighbour check, in PR 3a of four (SMD-5137)

PR 1 (OB1 PR 1045) built `claimed_neighbours`, and PR 2 (OB1 PR 1055) gave its answer `known`. This PR is the runner's rule. The brief's part, the lapsed claims next door and a check that couldn't run, is PR 3b: the maintainer split PR 3 on 2026-12-13.

**What changed in PR 3a.**
- **The rule** (`select.ts` `neighbourReasons`): a live claim on a neighbour, a piece's or the whole ticket's, skips the ticket, naming the neighbour, how it stands and the holder. A lapsed claim never released holds nothing. A claim in a state the rule doesn't know holds it. `known` false holds the ticket, and so does an answer with no `known` (the maintainer's call of 2026-12-13). The check runs after the label, board and "nobody's work" checks, only for a ticket all three leave clear: only such a ticket can be taken.
- **The read** (`facts.ts` `readNeighbours`): one `GET /v1/claims/neighbours` per candidate its own work leaves clear, after `GET /v1/brain` says the brain is stable and its board-sync current (`boardSyncStale`: a heartbeat neither stale nor ended, its last pass ended ok). A 404 on the first ticket is no route, said for every ticket; after a ticket was read, it is that ticket's failed read. A request that throws ends the reads, so a hung brain costs one time limit, not one per candidate. The key in the header, no redirect followed, a time limit, as the claims read. A neighbour or claim in a shape the runner doesn't read, a key that isn't one, a relation that isn't a lower-case word, or `known` neither a boolean nor null, is a read that failed; `known` null or left out reads as null, which holds.
- **A check that can't run holds nothing** (the maintainer's call of 2026-12-13): no REST URL or key, no route (a release before SMD-5137 PR 1, as stable is today at v2.2.0), board-sync stale, stopped, failing or with no pass finished since it started, a refusal, a request that throws or times out, or a shape not read. The ticket is taken, and its verdict carries a note the dry run prints (`note: the neighbour check did not run: …`) and the tick's log says (`note on SMD-…, …`): an unattended run never leaves it unsaid.
- **The dry run** reads the neighbours only once claims can be read, as it does a branch's PRs: a run takes nothing before then.
- **The docs:** `docs/agent-runner.md`'s "Choosing a ticket" and the runner's README list the check, its notes and its limits.

**Why.** An unattended run that starts next to another session's live claim changes code that session is changing, and nobody is watching to stop it.

**Held.**
- **`scripts/agent-runner/dry-run.ts --self-check`, "the neighbour check":** a known ticket with no claimed neighbour taken, with no note; a live claim one link away, and a live piece claim two links away through a settled ticket, each held and said; a lapsed claim holding nothing; a claim in an unknown state held; `known` false held, with a live claim other links reach said beside it; `known` null held; a check that couldn't run, and facts with no neighbour read, taking the ticket with a note; a ticket failing the label or board checks, or held by its own work, never asked and carrying no note.
- **"the claimed neighbours as the brain answers them":** board-sync current, and stale, stopped, failed, with no pass finished, absent or unread each said; no URL, key or ticket asking nothing; a brain not stable not read; an answer read whole, without its labels; the brain asked once, then each ticket, its key encoded, the key in the header, no redirect, a time limit; no route, asked once; a 404 after a ticket was read that ticket's alone, never erasing a live claim read; a request that throws ending the reads, the rest not asked; a thrown value that is no Error; one ticket's refusal its own; an answer with no `known`, or `known: null`, read as null; a relation word the rule doesn't know read with its claims; eleven shapes not read; a request that throws or times out, its message not quoted; the brain's own refusal.
- **"the whole dry run on stubs":** the neighbours asked only for the candidates their own work leaves clear; a lapsed neighbour claim leaving the ticket taken; a live one holding SMD-18; a ticket the brain doesn't hold held; a failed read a note under the verdict's reasons, and none for a ticket its own work holds; nothing asked while claims can't be read, a brain with no claim operations among them.
- **Mutants:** twenty-eight, each failing the dry run's self-check or the tick's: in the rule, a live claim holding nothing, a lapsed one holding, `known` false or null taken, a check that couldn't run holding or leaving no note, the neighbours asked for a ticket the board checks failed, the ticket between unsaid; in the read, board-sync's failed pass, unset staleness, end or state not checked, the tier not checked, `known` or a claim's shape taken loosely, a missing route asked of every ticket, a thrown request escaping, the key in the URL; in the dry run, the neighbours read while claims can't be, and the notes unprinted. Two survived the first run (the route asked of every ticket, the read while claims can't be); a case for each now fails them. From review pass 1: a late 404 erasing reads, a hung read going on, a board-sync with no pass current, an explicit null `known` refused, a narrow relation word, a thrown non-Error escaping, held tickets asked or checked, and the tick silent. Reading while claims can't be read is now the same mutant as asking held tickets: unreadable claims hold every ticket, so pass 1 dropped the guard that said it twice.
- **`scripts/agent-runner/tick-check.ts`:** a candidate's note said in the tick's log.
- **Suites:** the 18 runner self-checks CI runs (the dry run's 233 rows, from 195; the tick's 115, from 114), the scripts typecheck and the consistency checker pass.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A 404 after a ticket was read said "no route" for every ticket, erasing reads already made: a ticket seen next to a live claim was then taken | cold-read, walkthrough | A 404 is no route only on the first ticket |
| 1 | The tick logged nothing of a check that couldn't run, so an unattended run took tickets unchecked with no word anywhere, as every run will until a release carries the route | cold-read, walkthrough | The tick's log says each candidate's note |
| 1 | A board-sync with no pass finished since it started read as current, its links those from before | cold-read | Current only once its last pass ended ok |
| 1 | `known: null` said outright was refused and the ticket taken, while one left out held it; a relation word with a digit or hyphen refused the whole answer, its live claims with it | walkthrough | Both read: null holds, a new word is said as it came |
| 1 | A thrown value that was no Error escaped the catch and failed the selection | cold-read | Its name guarded |
| 1 | The neighbours were asked one by one for every candidate, held ones too, each under a 20 s limit: a hung brain could hold a tick ten minutes | cold-read | Only work-clear tickets asked; a request that throws ends the reads |

**Not taken.**
- The publish's re-check (`precheck.ts`) doesn't ask the neighbours: the ticket says the runner must not start beside a claim, and a run that started clear owns its work. A neighbour claimed during the run is the maintainer's to see in the draft PR.
- A neighbour's live claim whose PR merged holds the ticket: the runner doesn't look a neighbour's PR up. The claim ends with its lease, or when board-sync releases it as its ticket closes.
- The links are board-sync's copy: a link made since its last pass is unseen, and a claimed child board-sync never takes in is no neighbour of its parent (SMD-5218).
