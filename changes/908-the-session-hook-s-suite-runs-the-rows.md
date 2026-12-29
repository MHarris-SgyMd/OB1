# 908. The session hook's suite runs the rows that replace `RegExp.prototype.exec` in a process of their own, so its later timing rows are read at the regex engine's full speed (SMD-5695)

**Why.** SMD-5689 gave the suite a helper, `spending4714`, that makes one rule's long searches find nothing, as a Bun with a backtracking budget does, by replacing `RegExp.prototype.exec` for a call and putting it back. Assigning to it at all, even to put it back, leaves every regex of the process slower from then on. The SMD-4781 row, which holds the redaction of 4 MB of keys to 2 s, came after it, and in CI read 2,103 to 2,181 ms in three runs, with its output right each time. A failure there also skips every later step of the "Repo consistency" job.

**What changed.**
- **`spending4714` runs its texts in one child process** (`process.execPath -e`), which replaces `exec` there and answers with the findings and the redacted text. The suite's own process never assigns to it.
- **Each read says how many searches were cut short** (`capped`), and its row needs one or more for the scan and for the redaction: a child whose replacement did nothing would leave the rows holding nothing on a Bun with no budget.
- **The 2 s limit stays.**

**Measured.** On the maintainer's Mac, a 4 MB redaction before and after one swap and restore: 118 to 125 ms, then 237 to 255, on Bun 1.5.0; 124 to 131, then 243 to 250, on 1.4.3. The row's slowest shape, keys with digits on one line, read 948 ms in the suite before, run alone, and 456 ms after, run beside three other copies of the suite.

**Held.** The suite passes on 1.5.0 and on 1.4.3 (1,417 assertions each). On 1.5.0, each of these mutants fails it: `matchesOf` searching the whole text in place of `searchFrom` (three rows); `SEARCH_WINDOW` at 1024 * 1024 (one); the child's `exec` cutting nothing short (three).

**Not taken.** `db/test-live.ts` [51] has the same helper. The one timed row after it in its shard bounds a database statement's timeout at 5 s, which no regex's speed reaches.
