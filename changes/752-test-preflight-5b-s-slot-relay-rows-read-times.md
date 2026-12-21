# 752. test-preflight [5b]'s slot relay rows read times a second past a half minute — a slow preflight start no longer fails them (SMD-4775)

**What changed.** In `server-portable/test-preflight.ts` [5b], the slot relay block runs preflight against a coordinator heartbeat row it stamps, and three of its cases read a time from the words:
- **A broker away** stamped the row 10 s old with the relay's `for_s` at 50 and asked for exactly "for 60 s". It is now stamped 30 min old with `for_s` at 1171 s, and asks for "for 50 min".
- **A broker answering** stamped it 10 s old with `for_s` at 290 and asked for "for 5 min", which held only to a 29.5 s start. It now takes the same times as the broker away, and asks for "for 50 min".
- **A coordinator gone quiet** was stamped 600 s old and asked for "for 10 min", which also held only to a 29.5 s start. It is now stamped 571 s old.

The two 30-minute rows stamp every hour (`every_s` 3600), so 30 min is not stale; the quiet one stamps every minute, so 571 s is.

**Why.** Preflight reads the row's age on the database's clock (`now() - updated_at`), rounds it, and adds it to `for_s`. The age is the stamp's plus however long preflight took to start and reach that read, so half a second of startup made 10 s read 11 s and the words 61 s. The row failed this way in two full ci-parity runs on 2026-12-01, at a load of 60–76 and at a median of 12.8 with another session's run beside it.

Each time now sits a second past a half minute: 2971 s for the two 30-minute rows, 571 s for the quiet one. `ago` rounds a half minute up, so each reads the minute above until preflight takes 58.5 s to reach its read, and a backward step of the database's clock up to a second still reads that minute. In the two 30-minute rows, at a quick start, a sum that drops the age reads 20 min, the age alone 30 min, and the age counted twice 80 min; none reads 50 min short of a 19-minute start.

**Held.**
- **Before the change,** [5b] alone (the suite cut to [5b] in an untracked copy, removed after), with a 2 s wait between the stamp and preflight's run, failed the broker-away row alone, 331 of 332: preflight said 62 s.
- **After it,** [5b] passed, 332 of 332, with no wait and with a 57 s wait before each of the three cases in turn. A 60 s wait failed that case's row alone, 331 of 332, each past the 58.5 s edge: the broker away and the broker answering read 51 min, the quiet coordinator 11 min.
- **Mutants** of preflight's two sums (`r.for_s + c.ageS`), for a broker away and a broker answering in turn, each run against [5b], `preflight.ts` restored to its sha256 after. Each of the six failed its own row alone, 331 of 332: the age dropped read 20 min, the age alone 30 min, the age counted twice 80 min. By `ago`'s arithmetic, the answering row's old times (290 s and 10 s) read 5 min with the age dropped (290 s) or counted twice (310 s), so those two mutants passed it before; only the age alone (10 s) failed it.
- **Typecheck:** `tsc --noEmit` in `server-portable/` passes.
- **The rest shard under load:** five runs at once beside 16 CPU-busy loops, each on a Postgres of its own, at loads of 13–56 (median 46), passed 748 of 748 each, in 308–329 s. The first fix's five runs at a median of 36 had one start slow enough to read 61 s, the failure's reading.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The first fix held the broker-away row's seconds from 60 to 60 plus the case's own time. That range widened with the case's time: the age counted twice (70 s) passed once the case took over 10 s, and past 29.5 s of startup the words turned to minutes ("2 min") and failed the row | cold-read | times on whole minutes, as the block's other timed rows used: 50 min |
| 2 | Pass 1's 50 min was exactly 50 min, so it held only under 29.5 s of startup | cold-read | `for_s` 1170, so the sum starts at 49.5 min and holds to a 59.5 s start |
| 3 | The block's answering and gone-quiet rows, which the record cited as the pattern, sat on whole minutes too, so each held only under 29.5 s; and pass 2's 49.5 min sat on `ago`'s rounding edge, so a second's backward clock step read 49 min | cold-read | both rows moved to the same shape; every time a second past the half minute: 1171 s, 571 s |

**Not done.** The ticket's Verify asks for ten full ci-parity runs in a row with the rest shard passing; SMD-4775 stays open for them.
