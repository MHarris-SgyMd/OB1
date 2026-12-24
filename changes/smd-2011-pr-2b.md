---
type: added
bump: minor
tickets: [SMD-2011]
migrations: []
---

## Changelog

`search_thoughts` and `list_thoughts` take `valid_at` and `valid_now`, which read each result's valid window at a time. `valid_at` (an ISO-8601 time with its zone, or a date) marks each result that did not hold then with `notValidAt`, and keeps it: what held at that time, by what the brain records now. `valid_now` leaves those out instead, at `valid_at`'s time or now, and counts them. The reply's `validAt` gives the time, how many results were judged, and how many were marked or left out; over MCP a marked result shows `⚠ Not valid at <time>`. Both are off by default, when the window stays a label. This is valid time, judged with the pointers as they stand now, not what the brain believed at that time (that is `db/fold.ts --as-of`), and the window lags a supersession until sleep's window pass runs (SMD-2011 PR 2b).

## Record

valid_now and valid_at on the reads (SMD-2011)

PR 2b of SMD-2011, the second half of the reads. PR 2a (migration 183, OB1 PR 1227) put each result's valid window on the reads as a label; this PR reads it at an instant. PR 3 is the stated window, as an argument of `capture_thought` and `update_thought`.

**Why.** The ticket's payoff: "what held about connectors before the taxonomy work?" becomes a query, in valid time and by what the brain records now. What it believed then, before later supersessions were recorded, is a replay of the log (`db/fold.ts --as-of`, SMD-2117), which review pass 1 had the descriptions say. The default read labels a closed window and hides nothing (025's and SMD-2255's measurements); a read that hides rows says how many it hid (SMD-1725).

**Decided at PR 2's plan (2026-12-22, the maintainer):**
- `valid_now` and `valid_at` filter like the eligible mode: over what the read already fetched, search's window of min(100, 4 × limit) and list's page, the counts of what was read.
- A row outside `valid_at` carries `notValidAt`; the reply counts `notValidAt`, and `hidden` under `valid_now`.

**What it adds.**
- **The inputs**, on `search_thoughts` and `list_thoughts`: `valid_at`, refused unless an ISO-8601 time with its zone or a date (a clock with no zone, or a zone's abbreviation, is refused, as decided for PR 3's write argument), and `valid_now`.
- **The rule** (core/windows.ts): a window holds at an instant when it had begun (`from` at or before it; an undated thought is taken to have begun) and had not ended (`until` after it, or open). A window of no length holds at no instant.
- **valid_at alone** marks: every result carries `notValidAt`, and `validAt` gives `{at, read, notValidAt}`.
- **valid_now** leaves out, at `valid_at`'s time or now: `validAt` gives `{at, read, hidden}`, and on search `window`, the window's size. Search reads the eligible mode's window, so a page stays full where the window holds enough, and is not logged (a replay runs no filter). With `eligible` too, the window is judged first and the rule judges what held.
- **Over MCP**: a `⚠ Not valid at <time>` line on a marked result, and a line saying what the instant marked or left out.
- **A fault, not a quiet page**: a call that asks for either and whose window read fails (a brain before 183, the function closed to the role) answers an error.
- **Docs**: docs/event-log-as-truth.md's "Time" says what is built and what the valid-time read answers: valid time not acceptance time, windows of no length, the lag, which successor, and a close's transaction time. server-portable/README.md has a section, and docs/claim-validity.md says the pages and fetch show a bound rounded up to its millisecond, where `validity` gives it as stored.

**Tests.** test-rest-sql [49] through both doors on a real database; test-e2e-sql [29], that valid_now's search is not logged; test-server [51] for the rule, the reply and its words.

**Review passes.** Three passes. The first (a definitions and agent walkthrough, a cold read, and a run-it reader who checked every mark and count by hand over two doors, 14 instants and whole list walks, and found them right), the second (a reader of the first's fixes and of the landing on main, and an agent answering a year's questions through MCP alone) and the third (after main's merge: a reader of every consumer, who found the reads without either flag byte-identical to main's, and a property test of random histories over 11 seeds against a SQL oracle) changed:

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | valid_now's wider window, its cut to the limit and its staying out of the log were untested: at limit 100 the window is the limit | cold-read | test-rest-sql [49] at limit 2; test-e2e-sql [29] |
| 1 | A window bound of `infinity` or `-infinity`, which created_at allows, read as not begun or as ended | cold-read | windowHolds reads them as the infinities |
| 1 | Nothing told an agent that valid_at judges with today's pointers, so "what did we believe then" got the wrong answer | walkthrough | the descriptions say so, with the lag both ways, a date's start of day and one instant across a walk |
| 1 | A search valid_now thinned or emptied looked final, and a page another filter emptied said "nothing was read" | walkthrough, cold-read | the note says the window read and that a higher limit reads more; "no result left to mark" |
| 2 | The first pass's "a higher limit reads more" was said where the matches ran out before the window filled | cold-read, walkthrough | search's `validAt.window`; said only where the window filled |
| 2 | Through MCP alone an agent could not see which side of its window a marked result fell, that a held result held beside today's ⚠ lines, that the lag kept an old fact as current, or that the limit cut what held | walkthrough | each result's line under the flags; the note's held and shown |
| 2 | A bound JavaScript cannot read read as not begun or ended, where PR 2a's Expired line reads it as open | cold-read | read as begun, and as open |
| 3 | A bound with microseconds, which a capture's now() gives, was cut down to its millisecond, so within that millisecond a thought not yet begun held and one ended still held | run-it | windowsAmong reads each bound rounded up to the next millisecond (the maintainer's choice); test-rest-sql [49] at each millisecond either side, against SQL |
| 3 | The REST and tool descriptions did not name search's `validAt.window` | cold-read | named |


**Tidied while the files were open.** One valid-instant helper and one pair of input schemas where search and list each wrote their own, dead arms in the note, comments and labels made true to the code (one said valid_at filters; it marks).
