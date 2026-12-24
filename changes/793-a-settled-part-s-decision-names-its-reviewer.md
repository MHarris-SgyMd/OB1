# 793. A settled part's decision names its reviewer, proves the decision it read and records what an accept read — migration 171, before the first surface that decides a part (SMD-4446)

PR 3b-1 of SMD-4446. PR 3b, the decision over REST, MCP and the CLI, is cut in three: the store (this), REST and MCP (3b-2), the CLI (3b-3). PR 3b does not merge before SMD-4529 has landed.

**What changed.** Migration 171. No surface calls the decision yet.

- **`review_settled_part` takes a seventh argument, `p_was_at`.** 151's six-argument form is dropped and its grants carried by 166's helpers. A caller of the old form by position still resolves.
- **An actor is required, in SQL too.** `p_actor` must be an object with a `name` that is a JSON string and shows something, or a well-formed `agent_id`. Otherwise the decision is refused as a value, `ACTOR_REQUIRED`, before any row is read or locked. The session's envelope does not stand in, nor an earlier decision's in the same transaction.
- **`p_was` is the decision the caller read.** With `accepted` or `rejected` it comes with `p_was_at`, the row's `reviewed_at` as read; with `pending` or `stale` it takes none; either misuse raises (22023), the time not echoed. The row is compared on both, the time to the millisecond, and refused `STALE_READ` with its status and `reviewed_at`. A caller that gives no `p_was` decides the row as it stands, as before: requiring the proof is the surface's, in 3b-2.
- **Each decision of a row has its own time:** `now()` cut to the millisecond, or one millisecond after the row's last where that is not later.
- **An accept records what it read,** in three new nullable columns of `settled_parts`: `accepted_forced` (true only where `p_force` waived a moved text) and `accepted_older_fingerprint`, `accepted_newer_fingerprint` (each text's fingerprint as the accept read it). A reject clears them, and so does a status moved off `accepted` by hand (a trigger, `settled_parts_clear_accept_record`). `settled_parts_accept_record` holds the three together and to an accepted row. No row is rewritten: a part accepted under 151 holds none.
- **The replies** gain `was_at` and `reviewed_at`, and an accept's `forced`.
- **Preflight's by-hand remedy for 067** names 151 in its chain, and 151 by hand makes the six-argument form again beside 171's. Where the seven-argument form stands, the remedy is now followed by 171 (`THEN_PART_DECISIONS`).
- **Suites that seeded a decision with no actor** give one: test-preflight, test-rest-sql, four seeds of test-live [16], and test-schema [136] and [139], which now run against 171's body. test-live [16]'s restore list, which re-applies 151, ends with 171.

**Why.** 151 left three questions for the cut that first lets a reviewer reach the decision, and the maintainer answered them on 2026-12-13, with no part yet decided on a brain:

- A decision made with no envelope was made, and named no reviewer.
- `p_was` was the status alone. A rejection read, then an accept and a second rejection by others, and the first reader's accept landed (10 of 10, 151's review pass 4).
- A forced accept was recorded as any accept: the row said neither that it was forced nor at which texts.

A fourth, whether the key that recorded a part may decide it, was answered "any write key may, as a proposal's": nothing here bars one. Changing what a decision records is cheap before the first is made.

**Held.**

- **test-schema [155],** 18 rows: the shape (one form, the sentinels, the columns and their comments, the CHECK); the body 151's but for the lines 171 rewrites; 63 shapes of a missing actor, before any read, a name of one character a reader does not see for each run of the rule's class among them, and the session's envelope; a name alone, an agent id alone, a name that names nobody beside one, and a second decision in one transaction; the name rule's class asked of every code point; what an accept records and a reject clears; the three misuses of `p_was_at`; a decision made in between that leaves the status as read; a microsecond time matched by its milliseconds and not the next; three decisions in one transaction a millisecond apart, a last decision ahead of the clock, and one at `infinity`; a status moved off `accepted` by hand, which clears the accept's record; a forced accept and `p_force` of unmoved texts; the CHECK's three refusals and an accepted row with none; the grants carried from the six-argument form; a re-apply; and 151 applied again alone, which leaves two forms.
- **test-upgrade [20dc],** 11 rows, on Postgres: refused by name without either of 166's helpers, 151's table or a column of it; applied onto five parts, three accepted, none rewritten; the grants on the new form; no actor refused where 151 made the decision, and answered while another session holds the decision's lock; the name rule's class; a part decided before the file, its time in microseconds, decided by the reader holding it as a client's `Date`; a reject that waits on the lock behind another session's reject and accept, `STALE_READ` once they commit; a last decision ahead of the clock, with microseconds; a re-apply.
- **test-preflight:** the 067 remedy's text with the new tail, in both of its chains; no tail where the seven-argument form does not stand; and the by-hand step followed: 151 by hand leaves two forms and a six-argument call refused as not unique, 171 after it one form.

**Measured after.** With 151 applied again over 171, on PGlite (PostgreSQL 17): a call of two, four, five or six arguments, the six each typed, is refused `42725 … is not unique`; a call of seven, or one that names `p_was_at`, reaches 171's body. On PostgreSQL 16, test-preflight's row: the six-argument call, each typed, is refused the same, and answered once 171 is applied after. So 151's body, which asks no actor, decides nothing in that state. The live suite's rest shard met it: [16] re-applies 151 among its restores, and a six-argument seed later in that section was refused, the shard ending there, until 171 joined that list.

**Mutants.** 51 of the migration. 48 fail a row of test-schema [155], asked of that section cut out alone. One, `now()` not cut to the millisecond, stands there, PGlite's clock holding no microseconds, and fails test-upgrade [20dc] on Postgres; four were asked of that leg, and each fails a row. Two leave the same behaviour: a JSON null let past the type test is refused by the name test after it, and `forced` read from a moved text alone is the same past the refusal that `p_force` waives. On the first run three more stood, each read one way only: a stale part read as pending, the row's time against the reply's, and one fingerprint alone on an accepted row. Each has a row. Three more of preflight's tail (never said, always said, the six-argument form asked for) each fail a row of test-preflight's first shard.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The actor check passed a name nobody can see (a tab, a zero-width space) and a `name` that is no string (`{}`), and each was stamped as the reviewer | run-it | The name is a JSON string that shows something |
| 1 | The new CHECK refused a status moved off `accepted` by hand, which 151 allows | run-it | A trigger on the status clears the accept's record |
| 1 | After a decision time of `infinity` written by hand, every decision was at `infinity` | run-it | A last time that is not finite is stepped over |
| 1 | Four mechanisms were held by no row: the agent id's anchors, the cut of the caller's time, the refusal before any lock, the cut in the millisecond after the last | mutant | A row for each; the four mutants and seven of the fixes' own each fail one |
| 2 | The name rule's class lacked the private-use characters and the format characters outside the zero-width runs, so a name of tag characters was stamped and listed as nobody, and U+1680 was a space only by the database's ctype | run-it | The class holds them, each assigned in Unicode 15; of the code points not assigned it holds U+2065 alone |
| 2 | A `name` that is no string, or shows nothing, beside a good agent id was stamped as its JSON text | run-it | Such a name is not handed to the stamp |
| 2 | No row held the class's extent: cut to five characters, every row passed | mutant | A row with one code point of each run, on PGlite and on Postgres, and 22 characters a reader sees beside them |
| 2 | "Never share a time" did not hold after a status taken back by hand in the same millisecond; this record's lists were behind its rows | run-it, cold-read | The claim says its condition; the lists are the rows |
| 3 | Pass 2's rows asked 63 code points: a class that also took the Latin-1 and Cyrillic letters, refusing a name anyone can read, passed both suites | mutant | The class is read from the function and asked of every code point, on both engines: it strips its 27 runs and no other, and the listing's rule sees none of them |
| 3 | The class holds one unassigned code point, U+2065, where four places said it holds none; pass 2's row said the old class held no format character, and it held the zero-width ones | run-it | The words say what is so |

**Not taken.**

- **The listing (163) is not widened** to show the three columns. A function whose result type changes is dropped and made again under the same arguments, which 166's capture reads as the new form already standing. That is a file of its own.
- **A caller that gives no `p_was` is not refused.** SQL callers (the suites, an operator's hand) have no read to prove. The surface requires it in 3b-2.
- **A preflight row that detects two forms of the decision** is with 3b-2, the first cut that calls it. This cut makes the remedy that leads there end at 171.
- **No bar on the key that recorded a part** deciding it: the maintainer's answer.

**Follow-ups.** None filed.
