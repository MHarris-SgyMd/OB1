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
- **The read** (`facts.ts` `readNeighbours`): one `GET /v1/claims/neighbours` per candidate its own work leaves clear, after `GET /v1/brain` says the brain is stable and its board-sync current (`boardSyncStale`: a heartbeat neither stale nor ended, its last pass ended ok, and not holding on Linear's rate limit). No route is the REST core's own refusal, a 404 `NO_ROUTE` or a 405, said for every ticket not yet read and never over a read made; any other 404, a proxy's, is that ticket's alone. A request that throws, or a body that stalls after its headers, ends the reads, so a hung brain costs one time limit, not one per candidate. The key in the header, no redirect followed, a time limit, as the claims read. A neighbour or claim in a shape the runner doesn't read, a key that isn't one, a relation that isn't a lower-case word, or `known` neither a boolean nor null, is a read that failed; `known` null or left out reads as null, which holds.
- **A check that can't run holds nothing** (the maintainer's call of 2026-12-13): no REST URL or key, no route (a release before SMD-5137 PR 1, as stable is today at v2.2.0), board-sync stale, stopped, its last pass failed or stopped, no pass finished since it started, or holding on Linear's rate limit, a refusal, a request that throws or times out, or a shape not read. The ticket is taken, and its verdict carries a note the dry run prints (`note: the neighbour check did not run: …`) and the tick's log says (`note on SMD-…, …`): an unattended run never leaves it unsaid.
- **The dry run** reads the neighbours only once claims can be read, as it does a branch's PRs: a run takes nothing before then.
- **The docs:** `docs/agent-runner.md`'s "Choosing a ticket" and the runner's README list the check, its notes and its limits.

**Why.** An unattended run that starts next to another session's live claim changes code that session is changing, and nobody is watching to stop it.

**Held.**
- **`scripts/agent-runner/dry-run.ts --self-check`, "the neighbour check":** a known ticket with no claimed neighbour taken, with no note; a live claim one link away, and a live piece claim two links away through a settled ticket, each held and said; a lapsed claim holding nothing; a claim in an unknown state held; `known` false held, with a live claim other links reach said beside it; `known` null held; a check that couldn't run, and facts with no neighbour read, taking the ticket with a note; a ticket failing the label or board checks, or held by its own work, never asked and carrying no note.
- **"the claimed neighbours as the brain answers them":** board-sync current, and stale, stopped, its last pass failed or stopped, with no pass finished, holding on Linear's rate limit (its time passed or not, until a pass clears it), absent or unread each said; no URL, key or ticket asking nothing; a brain not stable not read; an answer read whole, without its labels; the brain asked once, then each ticket, its key encoded, the key in the header, no redirect, a time limit; no route by the core's `NO_ROUTE`, asked once; a 405 no route too; no route after a read keeping the read; any other 404, on the first ticket too and with a code of its own, that ticket's alone, never erasing a live claim read; a request that throws, or a body that stalls, ending the reads, the rest not asked, a read made before it kept; a thrown value that is no Error; one ticket's refusal its own; an answer with no `known`, or `known: null`, read as null; a relation word the rule doesn't know read with its claims; eleven shapes not read; a request that throws or times out, its message not quoted; the brain's own refusal.
- **"the whole dry run on stubs":** the neighbours asked only for the candidates their own work leaves clear; a lapsed neighbour claim leaving the ticket taken; a live one holding SMD-18; a ticket the brain doesn't hold held; a failed read a note under the verdict's reasons, and none for a ticket its own work holds; nothing asked while claims can't be read, a brain with no claim operations among them.
- **Mutants:** thirty-four, each failing the dry run's self-check or the tick's: in the rule, a live claim holding nothing, a lapsed one holding, `known` false or null taken, a check that couldn't run holding or leaving no note, the neighbours asked for a ticket the board checks failed, the ticket between unsaid; in the read, board-sync's failed pass, unset staleness, end or state not checked, the tier not checked, `known` or a claim's shape taken loosely, a missing route asked of every ticket, a thrown request escaping, the key in the URL; in the dry run, the neighbours read while claims can't be, and the notes unprinted. Two survived the first run (the route asked of every ticket, the read while claims can't be); a case for each now fails them. From review pass 1: a late 404 erasing reads, a hung read going on, a board-sync with no pass current, an explicit null `known` refused, a narrow relation word, a thrown non-Error escaping, held tickets asked or checked, and the tick silent. Reading while claims can't be read is now the same mutant as asking held tickets: unreadable claims hold every ticket, so pass 1 dropped the guard that said it twice. From review pass 2: a stalled body read as not JSON, no route told without the core's code, any 404 taken as no route, a 405 not, no route overwriting a read, a rate-limit hold read as current, a stopped pass unsaid, and a throw erasing reads made; the two pass-1 mutants of the place-in-the-loop rule went with it. From review pass 3: any coded 404 taken as no route; pass 2's stopped-pass mutant went with its branch, and pass 3's two of the hold's time went with pass 4's revert.
- **`scripts/agent-runner/tick-check.ts`:** a candidate's note said in the tick's log.
- **Run against stable** (v2.2.0, 2026-12-14, the branch's dry run with the runner's own config and keys, reads only): its board-sync heartbeat read as current with the runner's agent-kind key, its `NO_ROUTE` read as no route after one request, and SMD-4082 taken with the note under it, the other seven candidates skipped for it alone, each with the note.
- **Suites:** the 18 runner self-checks CI runs (the dry run's 239 rows, from 195; the tick's 115, from 114), the scripts typecheck and the consistency checker pass.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A 404 after a ticket was read said "no route" for every ticket, erasing reads already made: a ticket seen next to a live claim was then taken | cold-read, walkthrough | A 404 is no route only on the first ticket |
| 1 | The tick logged nothing of a check that couldn't run, so an unattended run took tickets unchecked with no word anywhere, as every run will until a release carries the route | cold-read, walkthrough | The tick's log says each candidate's note |
| 1 | A board-sync with no pass finished since it started read as current, its links those from before | cold-read | Current only once its last pass ended ok |
| 1 | `known: null` said outright was refused and the ticket taken, while one left out held it; a relation word with a digit or hyphen refused the whole answer, its live claims with it | walkthrough | Both read: null holds, a new word is said as it came |
| 1 | A thrown value that was no Error escaped the catch and failed the selection | cold-read | Its name guarded |
| 1 | The neighbours were asked one by one for every candidate, held ones too, each under a 20 s limit: a hung brain could hold a tick ten minutes | cold-read | Only work-clear tickets asked; a request that throws ends the reads |
| 2 | A body that stalled after its headers was read as not JSON, so the reads went on, a time limit each: pass 1's "one time limit" didn't hold | cold-read | The body read inside the request's try |
| 2 | No route was told by the 404's place in the loop: a proxy's 404 on the first ticket took every ticket, and a 405 was said as one ticket's refusal | cold-read, walkthrough | No route by the core's own `NO_ROUTE`, or a 405; any other 404 one ticket's |
| 2 | Board-sync holding on Linear's rate limit read as current, its links as old as the hold; a stopped last pass was said as no pass finished | cold-read, walkthrough | `limited` not current; a stopped pass said as stopped |
| 2 | No case held a throw after a live claim was read: a catch that erased every read would pass | walkthrough | A case; its mutant fails |
| 2 | The docs said two links through any settled ticket, where the server steps only over relates-to or blocks links through one linked to at most 20 | walkthrough | Said, with the limit in the README |
| 2 | An import left unused; `notes` said absent before the notes were, where select gives every verdict its list | cold-read | Taken out; the type says it |
| 3 | A rate-limit hold whose time had passed still held, the field waiting on the row for the next pass, so the check was skipped longer than the hold lasted | walkthrough | A hold counted only until its time; undone in pass 4 |
| 3 | Pass 2's branch for a stopped last pass could never be reached (the server ends the row for one), its test built on a shape the server never sends; the proxy 404's case carried no code, so any coded 404 would pass as no route | walkthrough | The branch out, the test on the real shape; the case carries `NOT_FOUND` |
| 4 | Pass 3's premise was wrong: board-sync clears `limited` only when a pass after the hold ends ok, so while the field is on the row no pass has copied the links since; pass 3 read a hold past its time as current. The failed outcome a held row carries kept the verdict right in practice | cold-read | Reverted: `limited` is not current, past its time or not; the case uses the row board-sync writes |

**For PR 3b.** The tick reads the neighbours once, at selection. When another key's claim on its first candidate sends it to the next, it runs that one with no fresh read, though the new claim may sit next door (review pass 2). PR 3b reads the neighbours again in `live.ts` after the claim: a live claim next door then hands the ticket back, closing every race between the selection and the claim, this one among them.

**Tidied while the files were open.** Docblocks brought to the rule as the passes left it and re-wrapped, one parse of the body where there were two, and the live run added to Held.

**Not taken.**
- The publish's re-check (`precheck.ts`) doesn't ask the neighbours: the ticket says the runner must not start beside a claim, and a run that started clear owns its work. A neighbour claimed during the run is the maintainer's to see in the draft PR.
- A neighbour's live claim whose PR merged holds the ticket: the runner doesn't look a neighbour's PR up. The claim ends with its lease, or when board-sync releases it as its ticket closes.
- The links are board-sync's copy: a link made since its last pass is unseen, and a claimed child board-sync never takes in is no neighbour of its parent (SMD-5218).
