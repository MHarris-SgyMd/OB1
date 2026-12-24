# 607. The secret scan's `url with a password` and `credential assignment` rules read a long run of words once, and a key after the run is found, in the session hook and in the brain's copy of its rules (SMD-4663)

**What changed** (`recipes/session-capture-hook/lib/secrets.mjs` and `db/sensitivity.ts`'s copy; hook 1.12.2).
- **`url with a password`** starts at the `://` and reads the scheme back from there, through a lookbehind. Before, it was tried at each word of a run of scheme characters (letters, digits, `.`, `-`, `+`) and read to the run's end each time, so the time grew with the square of the run.
- **`credential assignment`** has no unbounded loop over a name's prefix. Before, it was tried after each `_` of a run, and its loop read the run's words to the end each time. On a long run this passed JSC's backtracking limit, where the regex stops and reports no match.
  - The loops only moved where a match began. The lookbehind before the name lets it start after `_`, so `MY_API_KEY` is found from its `API_KEY`.
  - A prefixed `token` keeps a chain, bounded at eight words before it (review pass 2). A match can start at any of them, so any bound matches the same texts, but not within JSC's limit: with a bound of one the rule missed a key after 56,000 lines of `X_TOKEN=a.b.c.d.e.f.g.h`, and two was enough. Eight leaves room above two (review pass 4).
- **The Chrome capture extension** (0.7.2; `metadata.json` 1.2.2) reads both rules from its `data/sensitivity-patterns.json`, regenerated from `db/sensitivity.ts` by `scripts/gen-sensitivity-patterns.ts` (SMD-4721), so it gets them too. Its timings were not measured: Chrome is not on the maintainer's machine.
- **The README's Testing paragraph** names the new tests.

**What each rule matches.** On any text the old rules read to the end, every match of each rule has the same value, so the scan, its redaction, a refusal and the brain's tier are the same as before. They differ only where the old rule stopped at JSC's limit. There the new one finds the key the old one missed, except past about 1.1 MB of near-miss assignments on main and 1.3 MB here, where both stop (SMD-4714).

**Why.** SMD-4592's review pass 1 timed the rules on adversarial texts and found the URL rule's time growing with the square of the run. Measuring for this ticket found the assignment rule passing JSC's limit, and with it a missed key.

**What was measured.** Bun 1.4.3, 400 KB of each shape. The words were `alpha beta gamma delta omega kappa node io x9 README`. The machine's load average was 8 to 30, so the before times vary by a factor of two.

| Shape | Rule | Before | After |
| --- | --- | --- | --- |
| Words joined by `.`, `-` or `+` | `url with a password` | 5 to 11 s | under 11 ms |
| Words joined by `_`, either case | `credential assignment` | 0.6 to 6 s, then nothing found | under 11 ms |
| The same, then ` MY_API_KEY=<value>` | `credential assignment` | missed | found |

- On main, the time to the limit depends on the run's words and on the reader: in the hook's scan, 0.6 s on the ten words above and 2 to 6 s on the suite's five; in the brain's `sensitivityOf`, which tests for one match, about 0.4 s on the suite's five.
- `scanForSecrets` and `sensitivityOf` read each shape above in under 11 ms after.
- Twenty-six more shapes, some aimed at the new forms, were read in under 11 ms after: colons, `=`, `@`, `/`, quotes, many `://`, a URL's long password, a name with spaces before its `=`, and an `OB1_` name of 200,000 parts. On main the `OB1_` name took half a second at a quarter of that length.
- A repeated name and `=` or `:` with no space and no digit (`api_key=api_key=…`) is still slow, as on main (Not taken).
- Only Bun was measured. Node, which the hook also runs on, is not on the maintainer's machine.

**Held.**
- **The hook's suite:** 1,176 assertions, three new; the older assertions are unchanged.
  - A URL's password after 384,000 characters of words joined by `.`, `-` or `+`, and an assigned key after one joined by `_`, are found at their offsets, each text read in under 0.5 s. On main the URL texts take 4 to 18 s and the key is missed.
  - The scheme and the name start where they did:
    - `git+ssh`, `web+3d`, `db.1`, `s3-2`, `x.y-z` and a scheme after `.` are read; a bare `://`, `1https` and `_https` are not.
    - A name after `_` or `(` is read, and a `token` after a word and `_`. A name glued after a letter or digit is not, nor a `token` with no word before its `_`, or none.
  - A key is found after 200,000 lines of `SVC_A_B_C_TOKEN=x`, and after 70,000 of `GITHUB_TOKEN=a.b.c.d.e.f.g.h`.
- **Mutants:** fourteen of fifteen fail the suite. Each undoes one piece:
  - either rule put back as on main;
  - the URL rule's lookbehind, its `\b`, its first letter, its class narrowed to letters and digits, or without `.` or `-`;
  - the assignment rule's check before the name, its api-key core made to need a prefix, and the token's chain: read as one word and `_token`, unbounded, with no word before its `_`, or with none at all.

  The survivor drops the `\b` after the name (Not taken).
- **`db/test-live.ts` [51]:** the tables are equal, rule for rule. A URL's password after 384,000 characters of words joined by `.`, and a `MY_API_KEY=` after ones joined by `_`, restrict the text under their rule's label, each read in under 0.5 s. On main the first took about 6 s and the second was standard.
- **A differential fuzz** of main's two rules against these, over 200,000 random texts built from the pieces each rule reads, for each of two seeds: no difference in `test()`, the first match, every match, `scanForSecrets` or `sensitivityOf`.
- **An enumeration of 93,312 texts** around a value that ends in a name (review pass 1's): no difference in the first match, every match, the characters blanked or the tier.
- **A regression diff against main,** at the scan's level with and without the soft-wrapped view, and through `sensitivityOf`, over every transcript on the maintainer's machine and every file in the repository (5,059 transcript files, about 1.1 million texts; 1,955 repository files): no difference in the characters blanked or the tier.
- **JSC's limit:** after lines of each of the reviews' name shapes, the new rule finds a key at every size where main does, measured to 12 to 20 MB by shape. After names with a hundred prefixes, or ten words before `_TOKEN`, it finds the key up to the 14 and 20 MB tested; main misses it from 2 and 13 MB. The URL rule finds a password after ten near-miss URL shapes, many per text, at every size tested (at least 12 MB of each), as main does (review pass 3). Where both miss, after near-miss lines such as `api_key=a.b.c.d.e.f.g.h`, the new rule holds out 15 to 20% longer (SMD-4714).
- `./db/ci-parity.sh`, `scripts/check-consistency.ts` and commitlint pass.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The first form read the name back from its `=`. A value read back from a glued name could take in the next assignment's name and `=`, so the value after it was sent where main blanked it (2,070 of the 93,312 enumerated texts, 1,974 of them distinct) | run-it | review pass 1 (the scan gave a value's final `:` or `=` back), then review pass 2 (a forward rule, which reads no glued name) |
| 1 | The read-back form's loop over a name's prefix passed JSC's limit after about 155,000 lines of `SVC_A_B_C_TOKEN=x`, and a key after them was missed where main found it | run-it | review pass 1 (no prefix loop) |
| 1 | The record and the commit said the first match was unchanged for any text, though it changes where main stopped at the limit; said a glued name always starts a value; called every unprefixed key standard in the brain; and gave load-bound times as exact | cold-read | review pass 1 |
| 2 | The read-back form, and a forward form reading `<word>_token`, passed JSC's limit after about 56,000 lines of `X_TOKEN=a.b.c.d.e.f.g.h`, where main's chain did not | run-it | review pass 2 (a forward rule; the token's chain kept, bounded at eight) |
| 2 | The record miscounted the enumeration (readings for texts), offered the fuzz as evidence for cases it never built, read a size where a test stopped as a ceiling, and a comment still named matchAll's caller | cold-read | review pass 2 |
| 3 | No test held the URL lookbehind's `.` or `-`: `x.y-z://` matches without either, since a scheme can start after them | run-it | review pass 3 (`db.1://` and `s3-2://`) |
| 3 | Review pass 2's commit called the rule linear on every shape, past SMD-4704's; the record gave stopped bisections as 24 MB, the enumeration's count of distinct texts alone, and said the rules differ only at the limit, past which both stop; the comment did not say why the chain stops at eight | cold-read | review pass 3 |
| 4 | The hook's dry run, `cleanEpisode`, the gate, the model's excerpt, `prepare`, the agent runner's gate and the brain's tier, driven end to end on 157 transcripts and diffs, matched main wherever main read to the end; elsewhere the branch found the key main missed (main's runner gate passed a diff adding `API_KEY=` after a 40 KB `_` run, and main sent it in the model's excerpt) | run-it | none needed |
| 4 | The comment called the token chain's bound a margin without saying over what (a bound of one passes JSC's limit; two does not); the record put the limit's time down to letter case, where the reader decides it, and gave the shared limit as 1.2 and 1.3 MB; the URL tests' 2 s bound left little room under main on a fast machine | cold-read | review pass 4 (the bound's reason; the reader; 1.1 and 1.3 MB; a 0.5 s bound) |

**Tidied while the files were open.** The rules' comments, the tests' comments and messages, and this record's wording; the long-run test writes its three URL rows once.

**Not taken.**
- **A value that takes in the next assignment's name** and its `=` or `:` (`api_key = MY_SVC_9_api_key= <key>`) still sends the key after it, as on main. Review pass 1 fixed it for the read-back form; the forward rule needs the fix at the name, not the `=` (SMD-4713).
- **JSC's silent limit:** after about 1.1 MB of near-miss assignments like `api_key=a.b.c.d.e.f.g.h` on main, and 1.3 MB here, a later key is missed (SMD-4714).
- **A repeated name and `=` or `:` with no space and no digit** (`api_key=api_key=…`) is still quadratic: each `=` reads the rest of the run for the value's digit. It is the same in `credential flag` and in the brain's own `api_key` and `password_value` patterns, and fullwidth text reaches the brain in this shape after NFKC folding. Fixing it needs a bound that changes what the rules match (SMD-4704).
- **A URL with a password and no user** (`redis://:<password>@host`), and a scheme glued after `_`, are not read by the URL rule, on main and here; review pass 4's end-to-end run found them (SMD-4718).
- **The redundant `\b` after the name** stays: every character after a name is a quote, a space, `:` or `=`, so it always holds. It was redundant before too.
