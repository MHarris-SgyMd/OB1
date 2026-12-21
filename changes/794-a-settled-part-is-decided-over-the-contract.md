# 794. A settled part is decided over the contract — `review_settled_part`, which requires the read its caller made and names the part's read now where that has moved (SMD-4446)

PR 3b-2 of SMD-4446, on 3b-1's migration 171. The CLI is 3b-3. PR 3b does not merge before SMD-4529 has landed.

**What changed.** A new tool and REST route. No migration.

- **`review_settled_part(id, decision, was, was_at?, note?, force?)`**, a write-scoped tool, `POST /v1/settled-parts/{id}/review`. Any write key may decide, the key that recorded the part included (the maintainer's answer of 2026-12-13).
- **The read is required at the surface,** where 171 leaves it to an SQL caller. `was` is the part's status in the listing. With `accepted` or `rejected`, `was_at` is required: the part's `reviewedAt` there. With `pending` or `stale` it is refused.
- **Refusals, each by name:** `REFUSED_PART_STALE_READ` (409, new) with the part's `status` now, and not the time of its decision: the caller reads the part again; `REFUSED_PART_ALREADY_DECIDED` (409, new), which also answers a decision another reviewer made since the caller's read; `REFUSED_EDITED_SINCE` (409), which `force` waives on an accept; `REFUSED_REVIEW_ARGUMENT` (400) for force on a reject and the two misuses of `was_at`; `NOT_FOUND` (404).
- **The reply** says what the decision left and replaced, that no thought was written, the read a later decision passes, and who the row records as deciding it.
- **The listing's value says who decided a part and with what note** (the maintainer's word of 2026-12-15, after review pass 2 named it). Over MCP, `list_settled_parts`' value gave a part's `reviewedAt`, the time a later decision passes back, with the reviewer's kinds alone: the key's name and the note were in the text. A client reading the value had the time without them. It now carries `reviewer.name`, held as a key's name is anywhere in a value (no space, printable; else null, the text having it whole), and `reviewNote`, on one line and cut at the listing's bound. The note is the one sentence a prose tool's value carries beside the reply's own text: the value's guard holds every other string to a time, an id, a token or a key's name. REST's answer already gave both. The proposals' listing is as it was.
- **The store's decision is one module** (`server-portable/part-review.ts`), for the server now and the CLI next. It calls 171's function with all seven arguments, always: a call of six or fewer is refused as not unique where 151 was applied again by hand.
- **The listing gives what a decision takes.** A decided part's block has a `decided at:` line with the time whole, where it gave the day alone. Its first lines name the tool, where they said nothing decides a part.
- **Preflight's `settled parts` row** now reads the decision's forms. It warns where an older form stands beside the seven-argument one, saying which calls are refused and which are made. It fails where that form is missing and the ledger records its file. Either names the file to apply.
- **The GUI's page** still offers no decision (PR 3d-2); its sentence names the tool.

**Why.** PR 3 listed the parts and showed accepted ones on their thoughts, and nothing but SQL by hand could decide one. On the canary 83 parts waited, none decided.

**Held.**

- **test-server [41],** 19 rows, offline: each argument rule refused before the store is asked; what the store is asked, under the key's envelope; each of the function's refusals by the core's name, and their HTTP statuses; the reply branch by branch and its value's keys; each refusal's words; the fault's hints; the tool's place in the manifest and on its route; the listing's words; preflight's row in each state of the decision's forms.
- **test-rest-sql [3c],** 8 rows, on PostgreSQL 16 through both doors: an accept on the listing's read, no thought or audit row touched; the listing's status and time passed back over MCP; a rival's accept and reject in between, refused alike through REST and MCP with the part's read now, then made on that read; the argument refusals, no such part and a repeat; a read key and a capture key; a moved text refused, forced and recorded so; a stale part read as pending.
- **test-store-sql [10b],** two rows: the store's method on Postgres, and under a database whose default isolation is REPEATABLE READ.
- **test-preflight,** one row in the ladder: two forms warn, one form is the queue's row, the seven-argument form away fails on a ledger that records its file and says nothing without one.
- **Rows updated:** test-mcp's tool order; rest-client's input for every tool; the three rows that quoted the listing's old sentence; the GUI page suite's sentence; test-live [16d]'s pinned block of an accepted part, which takes the `decided at:` line (the first CI run failed that row: the suite had not been run for this cut).

**Mutants.** 58 of the cut's own code, and each fails a row. 43 of the core's operation, the routes, the manifest, the reply, the hints and preflight's row, asked of test-server [41] cut out alone. 15 of the store's module and of what reaches it, asked of test-rest-sql [3c] on Postgres. On the first run two stood: one was a dead argument, since removed (the reviewer's line took a word that changes nothing where a caller is given), and one a row whose unknown status the value's guard dropped before the status's own rule could. That row now gives a one-word status.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A refusal for a part decided since gave the status and time to pass, and an agent overrode the other reviewer on it without reading who decided or why | walkthrough | The refusal gives the status alone; the caller reads the part again |
| 1 | The same refusal told a caller whose decision another reviewer had already made to pass a read that was then refused | walkthrough | It answers that there is nothing to do (`sinceRead`) |
| 1 | A time given to the second was answered "a reviewer decided it since" | walkthrough, run-it | The refusal says what is known |
| 1 | The moved-text refusal said force or reject while the listing says the pass takes a waiting part up | walkthrough | It names the three choices |
| 1 | A NUL in a note was a 500 through both doors, for this decision and a proposal's | run-it | Refused as input, by one schema for both |
| 1 | Under a default isolation above READ COMMITTED every part decision was a fault, where a proposal's is made | run-it | The transaction is READ COMMITTED by name |
| 1 | Four mechanisms were held by no row: the reviewer's kind, the tool's fault hint, the guard on the decided time's line, the door's time format | mutant | A row for each |
| 2 | A repeat of the status read, with a time that is not the decision's, was told "a reviewer made that decision since your read"; and that answer against a plain repeat's told a guessed time from the right one | run-it | `sinceRead` is true only where the caller read another status |
| 2 | The moved-text refusal offered a reject of a part rejected already, which was then refused as a repeat, and promised a run of the pass | walkthrough | The reject is conditioned; the pass takes a waiting part up where it can |
| 2 | A refusal sent its reader to a listing whose first page may not hold the part: oldest judged first, and no read takes an id | cold-read | Each such refusal says the listing is paged; a read by id is SMD-5317 |
| 2 | A decision time written by hand as `infinity` prints no `decided at:` line and `was_at` takes no such word, so the part cannot be decided here | run-it | Said in the README: such a part is decided in SQL |
| 2 | A stale part found pending was told "it is undecided again" | walkthrough | No cause is given |
| 3 | The moved-text refusal named the listing with no status, so followed as written it listed the pending parts, and did not say the listing is paged | run-it | It names the status read and says so |
| 3 | The tool's description still said "reject it" of every part, and that the pass "judges its pair again" | cold-read | It takes the refusal's words |
| 3 | This record's changelog line still said the refusal gives the decision's time; and pass 2's row read as closing every answer that tells a guessed time from the right one, where an accept without force of a decided part at a moved text still does, by the order of the function's checks | cold-read, run-it | The line is corrected; the core's comment says which case is closed |

**Not taken.**

- **No check of who wrote the thought that shows a part.** A proposal's accept is refused without force where the side to stand is a capture-only key's text or of lower trust (`REFUSED_WRITER`). A part's accept reads no writer and no trust: any write key accepts a part whose showing thought is ingested text. Review pass 1 named the drop, and it is the maintainer's to decide: an accepted part marks a statement settled on every read.

- **`was` is not optional at the surface.** A caller over REST or MCP has read the listing, and the proof is one argument.
- **No rule for a note that begins with the pass's marker.** 067's marker is read on a proposal's rejection, not a part's.
- **The reply's value carries no reviewer's name,** as a proposal's does not; the text does.
- **`ACTOR_REQUIRED` has no code of its own.** A key's name is always the envelope's, so the function refusing it would be this server's fault to show: it answers `REFUSED` with the function's word.
- **A statement that returns to its thought's text** is still shown settled by an accept made before it left (151's open question): a decision does not retire one, and this cut does not change that.

**Follow-ups.** SMD-5317: no read takes a part's id (review pass 2). SMD-5254: no read shows what an accept recorded (whether it was forced, and at which texts). The listing's line about a moved text now says the listing does not say it, where it said the row does not record it.
