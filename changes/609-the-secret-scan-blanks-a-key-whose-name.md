# 609. The secret scan blanks a key whose name was taken into the value before it (SMD-4713)

**What changed** (`recipes/session-capture-hook/lib/secrets.mjs`; hook 1.13.1).
- **`scanForSecrets` walks each rule's matches with `matchesOf`,** not `matchAll`. After a match, it looks at the end of the value: a final `:` or `=`; a quote, spaces and a `:` or `=` right after the value; or a space after it, as after a flag's name. If one is there, the run of letters, digits, `_` and `-` before it is a possible name, and the next search starts at that run, not after the value. A name in the run is then found as it is anywhere else, by the rule's own pattern.
- The run is never read back past the value's start, and the next match's value starts after this one's end, so each value is read at most twice. Every rule's value starts after its match does, so the search always moves on; a check that it does keeps a rule added otherwise from looping.
- **Past the ticket's Work item 1,** which kept the give-back to a value ending in `:` or `=` so that the rescan stayed linear. The bound above keeps it linear for the other two cases. A quote, spaces and a separator after the value are Work item 2's case, and the ticket's third text needs it. White space after the value, line breaks included, is what a flag's or a bearer token's name has before its value. For the assignment rules it only adds cost: a value that ends at white space has its tail run read again (the last row of the table below).
- It applies to every rule with a value. The assignment, flag and `bearer token` rules can find a name in such a run.
- **The README's Testing paragraph** names the new tests.

**What each rule matches.** The first match of each rule is the same as before. Redaction reads every match: it blanks each character main blanks, and also the value after a glued name.
- **A refusal, the agent runner's gate and the model's checks** read a rule's first finding with no `skip`, so they read every text as before. The brain's tier comes from `sensitivityOf`, which this change does not touch.
- **With `skip` spans,** which only `scanSummary` passes, a rule's first finding can now be the value after a glued name in a span the summary cut, where main found none (review pass 1). The summary also scans each prompt whole, which finds the rule's first match there on both, so the summary has a finding for that rule either way; only its offset and its label differ.

**Why.** SMD-4663's review passes 1 and 2 found main's form: `api_key = MY_SVC_9_api_key= <key>` sent the key. Review pass 1 fixed it for the read-back form of the assignment rule by giving the final `:` or `=` back. The forward rule that shipped can't start at an `=`, so the fix went with it (Not taken in SMD-4663).

**What was measured.** Bun 1.4.3, `redactSecrets` with the soft-wrapped view, best of three, load average 11 to 14.

| Shape (400 KB) | Main | Branch |
| --- | --- | --- |
| One value of a run of `a1_`, `A1-`, `X_` or `OB1_A_` ending in a name and `=`, then a key | 5 to 9 ms, the key sent (blanked after `X_`) | 9 to 13 ms, blanked |
| Glued pairs (`api_key=<v>_api_key= <key>`), on one line or one per line | 135 to 180 ms, the key sent | 250 to 300 ms, blanked |
| Password lines (`password=<v>.MY_PASSWORD= <pw>`) | 140 to 190 ms, sent | 300 to 370 ms, blanked |
| Flag lines (`--api-key <v>(--token <key>`) | 100 ms, sent | 190 ms, blanked |
| Lines of plain assignments (`api_key=<v>`), each value followed by a line break | 146 ms | 147 ms |
| One value of 400 KB followed by a space | 3 to 4 ms | 5 to 6 ms |

On glued pairs, password lines and flag lines the branch takes about two to two and a half times main's time: it reads each value twice and blanks twice as many spans. The run-it review measured the suite's glued pairs, each run in a fresh process, at 2.4 times main's. Every shape's time grows in step with its length.

**Held.**
- **The hook's suite:** 1,269 assertions with main merged, two new; the older ones unchanged.
  - The ticket's three texts, and the same with a hyphened name, its value or its `=` on the next line, three in a chain, a password's name after `.`, a flag after `(` and a bearer token after `.`, are redacted to the expected text, with and without the soft-wrapped view. A name glued after a letter is still no name.
  - 400 KB of one value ending in a name, or of names chained in one value (`api_key=api_key=…<key>`), and 100 KB of glued pairs, are blanked whole in under 0.5 s.
- **Mutants:** nine of eleven fail the suite. Each undoes one piece: the give-back as a whole; the separator after the value; its quote, its spaces or its white space; a final `:`; the `-` in the name's run; the search restarted at the `:` or `=`, as SMD-4663's read-back form did; or begun again one past each match's start (review pass 1). The two survivors are the guards: the run walking back past the value's start, and the check that the search moves on. Neither changes anything in today's rules, since every value starts after its match does and follows a character outside the run (a `:`, `=`, quote or space). Both are kept: "a value is read at most twice" rests on the first, and the second keeps a rule added otherwise from looping.
- **An enumeration of 336,960 texts** around a value that ends in a name, widening SMD-4663's review pass 1 (a space or quote before the separator, a flag's space, password and flag names): the first finding is the same in every text, and no character main blanks is sent. Where the same assignment standing alone is blanked, main sent its value in 15,915 texts; the branch sends it in none.
- **A regression diff against main** at the scan's level, with and without the soft-wrapped view, over every transcript on the maintainer's machine and every repository file (5,132 transcript files, about 1.1 million texts; 2,036 repository files): no character main blanks is sent, no tier changes, and no redacted text that main's second scan reads clean is found again. The branch blanks more in 54 texts: 40 assignments, 11 passwords, two flags and a bearer token, each after a glued name.
- `./db/ci-parity.sh`, `scripts/check-consistency.ts` and commitlint pass.

**Work item 3, the other value rules.** `password assignment` has the same shape (`password=<v>.MY_PASSWORD= <pw>`), and so do `credential flag` and `password flag`, whose name a space follows (`--api-key <v>(--token <key>`), and `bearer token`, whose value takes a `.` (`Bearer <v>.Bearer <key>`); the give-back covers all five. `access key in a URL` stops its value at `?` and `&`, which come before its name, so it reads a glued name already. `url with a password` starts at a `://`, which the run given back never holds.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | No test held "a value is read at most twice": a search begun again one character past each match passed the suite, and took 5.5 s on 400 KB of names chained in one value | run-it | review pass 1 (the chain added to the timed texts) |
| 1 | The 200 KB of glued pairs took up to 454 ms in a fresh process, against the test's 0.5 s | run-it | review pass 1 (100 KB) |
| 1 | The record and the commit said a rule's first finding is unchanged; with `skip` spans it can be the value after a glued name, where main found none | run-it, cold-read | review pass 1 |
| 1 | The record did not say the give-back goes past Work item 1, or what white space costs; "a name on the next line" named a case not tested; "up to twice main's time" was under the measured 2.4 times; a comment still named matchAll; the comment did not say why the search moves on | cold-read | review pass 1 (a test of a name then a line break; the forward check kept) |

**Tidied while the files were open.** The cache of each pattern's `g` copy went, as `matchesOf` copies a pattern for each scan anyway; two test comments and a sentence of this record.

**Not taken.**
- **SMD-4768:** the hook's password rule reads no name with a digit in it (`OB1_DB_PASSWORD=`, `PG2_PASSWORD=`), so their values are sent, on main and here; `password=<v>_MY_PASSWORD= <pw>` is one form of it (review pass 1, run-it).
- **SMD-4704:** names chained with no digit (`api_key:api_key:…`, `--token=--token=…`) are still quadratic, as on main: 400 KB took 8 s on both (review pass 1, run-it).
- **SMD-4767:** found while timing this change. After the 64-hex rule has read a run of 16 or more hex digits, it takes about 2 s on 50 KB of spaces in the same process, and over 90 s on 400 KB, in the hook and in the brain. In a fresh process it takes 0 ms. This change does not cause it, and it does not make it worse.
