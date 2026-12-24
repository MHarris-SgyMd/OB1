# 628. The redaction no longer reads the whole text for each key it blanks — 400 KB of keys in tens of milliseconds, not over 10 s (SMD-4781)

**What changed** (`recipes/session-capture-hook/lib/secrets.mjs`; hook 1.13.3).
- **`textIndex`,** made once per `redactSecrets`, holds the text's line breaks, each line's reading as a block line, and where each growth from a given place ends. `growBlock` takes it in place of the text and reads the text from it, so the two cannot come apart: the soft-wrapped view has the same offsets and other line breaks (review passes 4 and 5).
- **A growth step reads the white space from its place outward.** Each step of `growBlock`'s growth ran `/\s+$/` over `text.slice(0, from)`, the text from its start, so each step took time in the text's length. In a run of 100 spaces the regex tried each start in the run too.
- **A growth that reaches a place another growth stood at ends where that one did.** Where a growth stands decides where it ends: the place, the direction, whether a block line has been met, and whether the hit's own line is hex alone. So each place is walked once per such state, and the ends are shared. Before, each key in a block grew over the whole block again, and each key with digits on a line of them over the whole line.
- **A line's ends are found by binary search over the line breaks, and its reading as a block line is made once.** Before, each finding looked for its line's ends from its place (`lastIndexOf`, `indexOf`) and read the whole line (`slice`, `trim`), so keys joined by commas on one line each read the whole line.
- **Whether a grown span crosses a line break is looked up,** not read from the span. Each key grown over a long line was read over the line.
- **The redacted text is built once, left to right.** Each span was replaced in a copy of the whole text, right to left. The merged spans are in order and apart, each starting past the last one's end, so the two give the same text.
- **The rebuild refuses a span that starts inside the one before it,** which would leave text out and move every later offset. That cannot happen today; it is a future change's silent mistake made loud. If it fires, the hook logs the error and captures nothing of that session, as for any error in `prepare`: nothing unredacted is sent (review pass 5, run-it). A comment at each cache's key says what must join it.
- `growBlock`'s and `redactSecrets`' docblocks say so; the README names the new tests.

**Why** (Work item 1). A CPU profile of `redactSecrets` on main, the ticket's shape (100 spaces, then `c` 64 times, on one line, 80 KB): 96% of the time was in `/\s+$/`, the growth's upward step. With one key per line (400 KB): 57% in `/\s+$/`, 21% in `redactSecrets` itself (the copies of the text) and 9% in `slice`. The scan itself took 3 to 12 ms on every shape. Two shapes the ticket did not name were slower than its own at 80 KB: keys with digits on one line (4.5 s; each is a block line, so each grew over the line), and a base64 block (1.8 to 2.2 s; every key grew over the whole block, each step reading back to the text's start).

**What this does not change: the scan.** `scanForSecrets` is the same as main's, and three shapes are still quadratic in it, on main as here (review pass 1, run-it): 40-character tokens joined by `/` on one line (7.1 s at 160 KB), private key headers with no END line, and quoted passwords repeated on one line. They are SMD-4811.

**Held.**
- **The hook's suite:** 1,273 assertions, two new, the older ones unchanged (two of their messages reworded: they named the right-to-left replacement). Five shapes, each redacted with the soft-wrapped view, every key blanked (or the block refused, one block): 400 KB in under 0.5 s, then 4 MB in under 2 s. The shapes are the ticket's (100 spaces, then a key, on one line), one key per line, keys with digits on one line, keys joined by commas, and a base64 block. Each size stops at its first slow shape, and 4 MB is read only once 400 KB passes. A reading over its limit is taken once more and the faster kept.
  - **Why 4 MB** (review pass 1). The line read, the line's ends, the line-break read and the copies each cost little per key: with any one put back, 400 KB can still pass, and at 2 MB a limit of 1 s was missed by as little as 1.1 times. At 4 MB each part's slowest shape takes 4.5 s or more, and 1.13.3's at most 0.5 s, under load. Which shape fails first, and how slowly, differs by machine and run.
- **What the caches and lookups must still give** (review pass 4): six small texts, each the smallest that a mistake in them changes, with the exact text each is redacted to: a key in prose after a key alone on its line, a key on the text's last line, a key that is the whole text, a private key header with `Ab1=` glued to it, a quoted key before a line break (soft-wrapped), and a block of a hex key, a key line and `Please`. The keys are made from a seed. Main's module passes it; each of the four mutants the suite had let through fails it, and so does a fifth that failed only by its time; the branch passes both.
- **Each of the six parts put back alone, in the suite** (`lib/secrets.mjs` swapped for a copy, backed up outside the repository and restored after, its sha1 checked): the timing assertion fails, and only it. The step's regex and the shared ends fail at 400 KB (16.5 and 40.9 s); the line read, the line's ends, the line-break read and the copies at 4 MB (3.4 to 16.6 s at the first shape to fail).

**Measured after.** Bun 1.4.3, `redactSecrets` with the soft-wrapped view, on the test's five shapes, one process per cell, load average 11 to 30. Main was stopped at 10 s.

| Shape | Main, 80 KB | Main, 400 KB | 1.13.3, 400 KB | 1.13.3, 4 MB |
| --- | --- | --- | --- | --- |
| 100 spaces, then a key, on one line (the ticket's) | 0.65 to 0.85 s | over 10 s | 14 to 20 ms | 121 to 141 ms |
| One key per line | 17 to 50 ms | 0.29 to 0.40 s | 26 to 30 ms | 225 to 246 ms |
| Keys with digits on one line, a space between | 4.5 s | over 10 s | 32 to 40 ms | 363 to 382 ms |
| Keys joined by commas | 17 to 35 ms | 0.29 to 0.38 s | 11 to 14 ms | 112 to 121 ms |
| A base64 block (one block) | 1.8 to 2.2 s | over 10 s | 28 to 33 ms | 257 to 301 ms |

- **In the whole suite,** under load (load average 16 to 25), the shapes took 17 to 64 ms at 400 KB and 140 to 494 ms at 4 MB. One run beside a fuzz took 341 ms on the block at 400 KB, against its limit of 500 ms.
- **Memory.** One redaction's process peaks at 183 to 191 MB at 4 MB and 614 to 790 MB at 16 MB, most of it the growth's cache; main did not finish 4 MB.
- **Every result is main's.**
  - A fuzz at two levels, 90,000 random texts on three seeds, and 20,000 more on the final code: hex keys in each case, with `0x`; base64 lines and `=`-padded runs; words, labels and capitalised words; `NAME=value` runs, paths, URLs, quotes, armor lines; quoted values a soft wrap cuts, a key inside ending at the wrap; every kind of line break and space. Each key-material finding's grown span (1.53 million, the branch's called in order with one shared index) and `redactSecrets`' whole result, with and without the soft-wrapped view and a random `skip`: no difference. Each of five mistakes put into the new code is caught; two of them never change `redactSecrets`' result (the span grown wrong merges into an earlier one that covers it), so the fuzz compares the spans too.
  - A regression diff over every repository file (1,984 texts) and every transcript on the maintainer's machine (5,397 files, 1,179,442 texts), each redacted as written, with the soft-wrapped view, and one-lined as an ask is: every result the same, about 58,000 with a redaction.
  - The reviewers' own fuzzes (240,000 calls on four seeds, recounted by a rerun), every text of up to three of ten pieces with eight separators (194,428 calls, recounted), unusual strings (lone surrogates, `\u0085`, white space only), and the hook's own dry run on made-up transcripts with main's module swapped in: no difference. These harnesses live outside the repository; the six cases above are what the suite keeps of them.
  - A mutant analysis (review pass 4): 62 mutants of every condition and bound the change added, each inverted, shifted by one or dropped. 30 change a result; the other 32 were each argued unable to (most are masked by the merge, which keeps the earlier finding's span).

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | With the line read, the line's ends, the line-break read or the copies put back, the test failed at 2 MB by as little as 1.1 times its limit of 1 s, so on a fast machine it might pass | run-it | review pass 1 (4 MB in under 2 s; a slow reading taken twice) |
| 4 | Four mutants of the new code that change a result passed the suite: the line's reading kept once for the whole text (a key in prose sent), the last line's end one short (a key's last character sent), the growth's key without the hex line, and the crossing check one place late (a value refused as a block); two more failed it only by their time | mutant | review pass 4 (six cases with their exact redacted text) |
| 4 | `growBlock` took the text and its index apart, and the rebuild took the spans' order on trust: a caller with the soft-wrapped view, or a merge that moved a span's start, would be wrong with no error | cold read | review pass 4 (the index holds its text; the rebuild refuses) |
| 5 | The check that the index was made from the text compared the two strings' contents whenever they were separate objects, so a caller passing an equal string made apart would pay the text's length for each finding, slow again with no error | cold read | review pass 5 (`growBlock` reads the text from the index) |

**Tidied while the files were open.** Two docblocks reworded after `growBlock` came to read its text from the index, the timing test's comment cut to what it checks (the times are here), and three of this record's lines brought up to date. No code changed: both code files compile to the same code with comments dropped.

**Not taken.**
- **Bounding the growth itself** (a cap on how far a key grows). The shared ends make it linear without changing a span. A cap would be state the growth reads, so it would have to join the cache's key (the comment at the key says so).
- **Pinning the five timing shapes' redacted texts in the suite** (review pass 1, cold read). The timing test checks every key is blanked or the block refused; the six small texts under Held are pinned, and that every other result is main's rests on the measurements above.
- **Number keys for the growth's cache, and a lighter test** (review pass 3, run-it). The cache's string keys are most of the 614 to 790 MB at 16 MB, and one 4 MB redaction, as the test runs five, peaks at about 190 MB in a process of its own. A session's text is far smaller than 16 MB, CI's runners have the memory, and main does not finish 4 MB at all.

**Follow-ups.**
- **SMD-4811:** the scan is quadratic on tokens joined by `/` on one line, private key headers with no END line, and quoted passwords on one line (review pass 1, run-it).
