# 816. plan_context's board carries the agenda's first rows, and each tool says which question it answers (SMD-5392)

**What changed.**
- **The agenda's first rows on the board (option a).** `board.top` holds the agenda's first 3 rows, read whatever the request in a second agenda call. That call runs beside the board's keyed call, under the same time left, as the agenda answers with no argument: open, startable, unclaimed and unstarted work.
  - Each row gives its place, kind (ticket or open item), key, title and score, and `onBoard`: true where the board's read lists it too.
  - `total` says how many the agenda ranks, and `claimsRead` is the agenda's: false where this role may not read claims, so claimed work may be among the rows.
  - Out of time, cancelled or failing, `top` is `{read: false, reason}`, and an unexplained failure is logged. Every reply now waits on this read too, and a brain whose agenda fails logs a line each call, where a request naming no ticket logged none before.
  - A board not read still gives the rows.
- **The words.** Over MCP the rows sit under `## Agenda: ranked first now, whatever the request (3 of N; the agenda tool says why)`, before the board's heading.
  - A title is quoted on one line and cut to 40 characters, the cut counted in the `trimmed` gap.
  - A row the board lists says `[also on the board]`; with claims not read, a line beside the rows says claimed work may be among them.
  - The compact value carries each row's place, key, score and mark, and `claimsRead`, and no title.
  - A REST core older than this server sends no `top`: no section is said, and the value carries none.
- **The agenda's deadline counts the wait for a connection.** The store's agenda read under a deadline, which only plan_context gives, now counts it from the call, taking off the time spent waiting for a pool connection, and sends no statement once the wait has spent it. On a busy pool, or a pool of one, the two agenda calls had each taken one whole deadline, end to end. Every other read under a ceiling (`underCeiling`: the unreviewed and override marks, the claimed neighbours, the catalog question) still bounds its statement, not the wait, as the neighbours' ceiling says.
- **The descriptions (option c).** The agenda's now opens by saying it answers "what should I work on next?" and "what matters now?". `plan_context`'s says it is for planning a request already in hand, sends the other question to the agenda, and describes `board.top`. The server README's rows say the same, and the REST client's generated files carry both descriptions.
- **The reply's size.** At their longest (three rows, ids for keys, titles cut to 40), the rows add about 740 characters to each tested shape:

  | Shape | Before | After | Ceiling before | Ceiling after |
  | --- | --- | --- | --- | --- |
  | The default 8 hits | 15,626 | 16,367 | 16,000 | 16,700 |
  | With claims and topics | 17,339 | 18,080 | 18,000 | 18,700 |
  | With settled parts | 18,990 | 19,731 | 19,500 | 20,200 |
  | 20 hits, every list full | 61,813 | 62,554 | 65,000 | 65,000 |
  | That, with settled parts | 69,953 | 70,694 | 70,600 | 71,300 |

  Five rows with 48-character titles came to about 1,260. The maintainer chose (2026-12-17) the three lean rows and moving the ceilings by their cost. SMD-5233's size for the whole reply is still to choose; the budget docblock in `core/plan.ts` and the README's row record the figures.
- **Tests.**
  - test-server [37] checks the second call's arguments, the deadline and each way it is not read, a row the board lists, one the hits name on a board not read (unmarked), the agenda's `claimsRead`, and that a board not read still gives the rows.
  - [37] also checks the words: the heading before the board's, a forged title on one line, the mark, the claims line, not read and none each said, an older core's value with no section, and both descriptions.
  - [37c]'s stores answer the call with no keys empty, so its rows match the board's own lines.
  - test-store-sql [24] holds a pool of one busy for 700 ms: an agenda call given 300 ms is cancelled at its turn (57014), the same call on the free pool answers, and a claimed neighbours' read queued the same way answers, its ceiling bounding the statement.
  - test-rest-sql [17b] compares the board's rows with `GET /v1/agenda` on a real database, over both doors: the same places, keys and scores, and SMD-9951, urgent and on the board, marked.
  - 24 mutants: 23 fail a row, and one, the older core's guard removed, crashes the suite on that value. One more, before review pass 1, was equivalent: an open item marked by its key, which no ticket key in the agenda's form ever is, so the guard it tested went.

**Why.** On 2026-12-15 both brains answered "what is the highest value unstarted open issue to work on next?" from `plan_context` with session summaries of earlier "what next" questions. Seven of eight were from September to November, and their board ranked only the tickets those named. The agenda's top two at that moment, SMD-5000 and SMD-5001, appeared nowhere. It happened again on 2026-12-17, when this ticket was picked.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | `[also on the board]` came from the keys the hits name, so it was said of a board not read (out of time, failed, or before migration 126) and of a named ticket past the board's list | run-it | The mark is the board's read: `onBoard`, set from the tickets it lists |
| 1 | test-rest-sql [17b]'s check of the marked row held with no row marked; SMD-9951 reached the agenda's first three only by a tie-break of keys | cold-read | SMD-9951 urgent, and its own row asserted marked |
| 1 | On a role that may not read claims, the agenda leaves nothing out for a claim, so its rows may be claimed work, while every word said "unclaimed" | cold-read | The agenda's `claimsRead` carried, and a line said where false |
| 2 | Both agenda calls took the time left, fixed before either held a connection; on a busy pool or a pool of one they ran end to end, the board's read taking up to twice its deadline | run-it | The store's ceiling counts from the call, the wait for a connection taken off it |
| 2 | The description said the title was cut over MCP and implied REST's whole; the core cuts it for both | cold-read | The description says both |
| 2 | With no rows and claims not read, a line spoke of "these rows" | cold-read | Said only beside rows |
| 2 | The record did not say every reply now waits on the agenda's read, nor that a failing agenda logs a line each call | cold-read | Said under what changed |
| 3 | Pass 2's ceiling counted the pool wait for every read under one, the neighbours' too, whose ceiling is documented to bound the statement and not the wait: the claimed_neighbours tool failed under contention where it had answered | run-it | Only the agenda's deadline counts the wait; every other ceiling bounds its statement again |
| 3 | A deadline the wait had spent still sent the statement, at a 1 ms timeout a quick one could beat | run-it | No statement is sent: the call rejects as a cancelled one, 57014 |
| 3 | The plan_context description said one deadline bounds "the two waits", and `PLAN_DEADLINE_MS` "the board's agenda call", where there are now the agenda's rows too | cold-read | Both name every wait |

**Tidied while the files were open** (one commit after the third pass; no behaviour change). Comments and prose that still described a rule a later pass replaced: one agenda call where there are two, a row "the hits name" where the board's read marks it, and the store ceiling's callers. The descriptions, the README, the record and the row's docblock now list a row's kind. In code: a cast `boardOf` no longer needs, two test rows' descriptions, and a test section's heading.

**Not taken.**
- The query_log row logs the board's tickets alone, not the agenda's rows or why they were not read (review pass 1, recorded): nothing claims it does.
- The ticket's second work item, whether old "what next" summaries are noise or history, was not decided here; the maintainer asked for options (a) and (c). SMD-3054 measures moved-status notes, and SMD-5390 turns past overrides into priority findings.
- Option (b), recognising a "what next" request, is not built: (a) answers it for every request.
