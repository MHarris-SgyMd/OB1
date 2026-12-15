# 633. A password's name with a digit in it, or a number after it, is a name — its value is blanked by the hook and restricts the text in the brain (SMD-4768)

**What changed** (`recipes/session-capture-hook/lib/secrets.mjs` and `db/sensitivity.ts`, the same in both; hook 1.13.4).
- **The name** was `\b(?:passw(?:or)?d|[A-Z_]*PASSWORD|PGPASSWORD)\b`, under the `i` flag. `[A-Z_]*` takes no digit, and `\b` falls only at a word's ends. So a word with a digit before its `password` was no name. It is now `(?:\bpasswd|password(?<!(?<!\w)\d+password)(?:_?\d+)?)\b`. The rule finds the name where `password` stands, at the end of any word, and reads back from there only over digits.
  - **Work item 1:** `OB1_DB_PASSWORD`, `PG2_PASSWORD`, `S3_SECRET_PASSWORD`, `MYSQL8_ROOT_PASSWORD` and `db2_password` are names.
  - **Work item 2, decided:** a number after `password`, with or without `_` (`REDIS_PASSWORD_2`, `PASSWORD2`, `PASSWORD_12`), is still a password's name: the second of two passwords, or a form's confirmation. Another word after it is not: `POSTGRES_PASSWORD_FILE=/run/secrets/db` is a path, and `PASSWORD_HASH`, `PASSWORD_MIN_LENGTH` and `PASSWORD_2_PROD` are read as before, not blanked.
  - **A word of digits and `password` is no name** (review pass 1): no variable starts with a digit, and `1Password: <word>` is a product's name, which the first commit blanked and the brain read restricted. The read-back follows `password`, so a run of digits is read once, not from each of its places.
  - Every name main read is still read: each is a word of letters and `_` that ends in `password`, `password` itself among them, so no digit stands before it. Only `passwd` keeps its word boundary before it, as before.
- **The value's guard** (a second name is no value, SMD-4542) is main's, unchanged (review pass 1). The first commit read a name there with digits too, and that sent what main blanked: a weak password before a `:` (`password=Password123: login failed`), and a quoted value that starts with a name with a digit (`password: 'PASSWORD2=<a b c>'`). With main's guard, a name with a digit given as another's value is blanked as that value, and its own value after it (SMD-4713 gives the name back): `password: REDIS_PASSWORD_2 = <it>`, which main sent, is blanked whole.
- **The Chrome capture extension's** `data/sensitivity-patterns.json` is regenerated from the brain's table (check 58), extension 0.7.4.
- The comment above the rule says why, in both tables. The hook's README names the new tests.

**Why.** On main (1.13.3), with a made-up value:

| Text | Hook | Brain |
| --- | --- | --- |
| `DB_PASSWORD=hunter22` | blanked | restricted |
| `OB1_DB_PASSWORD=`, `PG2_PASSWORD=`, `MYSQL8_ROOT_PASSWORD=hunter22`, `S3_SECRET_PASSWORD: hunter22`, `db2_password = 'hunter22'` | **sent** | restricted (`password_value`) |
| `REDIS_PASSWORD_2=`, `PASSWORD2=`, `PASSWORD_12=hunter22` | **sent** | **standard** |

A password under 16 characters is read by no other hook rule, so each reached the brain whole. The brain's own `password_value` pattern starts a name after `_`, so it read the first group; neither it nor the copied rule read a number after `password`.

**Held.**
- **The hook's suite:** 1,275 assertions, two new, the older ones unchanged.
  - Twenty-four texts are redacted to their exact text, with and without the soft-wrapped view:
    - the ticket's five names, `PASSWORD2`, `db2_password`, `PASSWORD_12` and `passwd`;
    - a digit glued before `password` (`PG2PASSWORD`, `x1password`), and a number of two digits without `_` and of three with it (`PASSWORD12`, `PASSWORD_123`) (review pass 2);
    - two names given as another's value;
    - two weak passwords before a `:` and two quoted values that start with a name, blanked whole as on main (review pass 1);
    - `PASSWORD_FILE`, `PASSWORD_2_PROD`, `passwordless`, `1Password: <word>` and `12Password: <word>`, left whole.
  - 400 KB of words with digits joined by `_` (`password` among them, then `_2` and a word), of `_1`, or of `PASSWORD_1_`, then `REDIS_PASSWORD_2=<it>`, is read by the rule in under 50 ms, and the password is found at its offset, the only match. A reading over 50 ms is taken once more and the faster kept, and the first slow shape ends the test.
- **`db/test-live.ts` [51]:** the same for the brain's table.
  - The ticket's names, `PASSWORD_12`, `PGPASSWORD=Spring2024password: ok`, and `PG2PASSWORD`, `MYSQL8PASSWORD` and `PASSWORD12` (review pass 2) restrict their text. `REDIS_PASSWORD_2`, `PASSWORD2`, `PASSWORD_12`, `PG2PASSWORD`, `MYSQL8PASSWORD` and `PASSWORD12` do so under the copied rule's label alone: the brain's own pattern reads none of them. The four other words stay standard.
  - The 400 KB texts are read by the copied rule in under 50 ms, and restricted by `sensitivityOf` in under 0.5 s. Their password's name is one main reads standard, so the tier can fail too (review pass 1: under `PG2_PASSWORD` the brain's own pattern restricted it on main).
  - Main's `db/sensitivity.ts` fails both (run alone).
- **Mutants** of the hook's rule, eight, each run against the whole suite. Each fails at a new assertion:
  - main's name, and the name without its number, fail both: the 400 KB texts' password is named `REDIS_PASSWORD_2`;
  - a number of one digit, no `1Password` exclusion, no `passwd`, and the first commit's guard, read with digits (it sends the four texts main blanked), each fail the first;
  - a name with any word after `password` fails both: it blanks the three words, and takes about 20 s on the first 400 KB text;
  - a name read from each `_` to the run's end (`(?<![A-Za-z0-9])\w*password`) takes about 20 s on the first 400 KB text, and fails the second, as it fails SMD-4663's and SMD-4713's.

  Six more, which passed review pass 2's copy of the tests, now fail the first: no digit glued before `password`; no digit before it at all; the `1Password` exclusion without its `(?<!\w)`; a number of at most two digits; a number of two digits only after `_`; and only a one-digit product name excluded. The first three send `PG2PASSWORD`'s and `x1password`'s values; the others miss `PASSWORD_123` or `PASSWORD12`, or blank `12Password`'s word.

  `\b(?:passwd|[A-Z0-9_]*PASSWORD(?:_?\d+)?)\b`, tried on the first commit's rule, passed: it matches the same names from the word's start, and reads each word once, since `\b` falls only at a word's ends. It is an equivalent fix, but for `1Password`.
- **A regression diff against main.** It compared every finding of the hook's scan, with and without the soft-wrapped view, and `sensitivityOf`'s tier and labels. It covered every transcript on the maintainer's machine (5,871 files, 1,294,091 texts) and every repository file (1,984 texts). Every difference is one of these, and every other finding and tier is main's:
  - **A finding added** (transcripts 1,980, repository 84, in each view): each a `password assignment` whose name has a digit in it. The most common names are this repository's own `OB1_…_PASSWORD`.
  - **A finding dropped** (transcripts 12, repository 1, in each view): each inside a branch span whose name has a digit, a value run on with no space, as a literal `\n` in an env string (`deploy/test-tier-sh.ts`), now read from its first name.
  - **A tier raised** (transcripts 219, repository 18): standard to restricted (208 and 16), or personal to restricted (11 and 2), each under `password assignment` alone.
  - Before review pass 1, the same diff raised 254 transcript texts from standard. In each view, 52 of the added findings were named a digit and `Password`, and 38 were dropped where main took a name with a digit for a value.
- `scripts/check-consistency.ts` (check 58 holds the extension's regenerated copy) passes.

**Measured after.** Bun 1.4.3. The rule alone, on 400 KB of each shape (words with digits joined by `_`, `_1`, `OB1_`, `PASSWORD_1_`, `x9_PASSWORD`, `1PASSWORD`, `PASSWORD_1=`, `OB1_PASSWORD=`, `pw2_password: x` lines, and others): 0 to 1 ms in both tables, as on main. On 400 KB of digits, of digits and then `password=`, and of `1password` and `11password=` repeated: 0 ms. Eight shapes that repeat a name with digits on one line, quoted, unquoted and through a getter, each 100 KB: 0 to 1 ms, as main reads their letter-only twins. The run-it reviews timed each rule in a process per shape: pass 1 the first commit's, 28 shapes at 400 KB and 8 at 4 MB, at most 9.3 ms and 20 ms; pass 2 this one, 34 shapes at 400 KB and 15 at 4 MB, all linear, and 13 that work the read-back at 4 MB under four warm-ups, where it took at most 9 ms.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The value's guard, read with digits, took a weak password before a `:` (`Password123:`) for a name, and sent it | run-it | review pass 1 (main's guard) |
| 1 | …and a quoted value starting with a name with a digit, sent whole or in part | cold read, run-it | review pass 1 (main's guard) |
| 1 | `1Password: <word>` was blanked and restricted: 52 findings in the transcripts | cold read | review pass 1 (a word of digits and `password` is no name) |
| 1 | No test had a number of two digits, or a name main read standard behind the 400 KB texts in [51] | cold read | review pass 1 (`PASSWORD_12`; `REDIS_PASSWORD_2` as the tail) |
| 2 | No test had a digit glued before `password` (`PG2PASSWORD`), a number of two digits without `_` or of three, or a product name of two digits: six wrong rules passed | cold read, run-it | review pass 2 (five texts in the hook's suite, three in [51]) |

**Tidied while the files were open.** One phrase, "blanked with its own value", reworded in both tables' comments, the hook's test comment and here; the sentence on main's names; and the measurements name the rule each review timed. No code changed.

**Not taken.**
- **`passwd` after `_` or with a number** (`db_passwd=<it>`, `passwd2=<it>`) is still no name to this rule, as on main. The brain's own pattern reads `db_passwd`; neither reads `passwd2`.
- **A word after the number** (`PASSWORD_2_PROD`), like a word after `password` (`DB_PASSWORD_PROD`), is no name, as on main.
- **`Password123:` read as a name.** After `PGPASSWORD=Password123: authentication failed`, the password is blanked, and then `Password123:` is read as a name with a number, so `authentication` is blanked too. Nothing is sent that main blanked.
- **More words are names, as the decision has it** (review pass 2). A number after `password`, or a digit before it, now names a password in prose and code too, as `password = forms.CharField(…)` and `strpassword: helper` already did on main: `password1 = forms.CharField(…)` (Django's form fields), `Don't use password123: attackers…`, `sha256password: deprecated`, `_1Password: <word>`. Each blanks a word and restricts the text; none sends one.
- **Older gaps the reviews met, on main as here, that the new names now reach too:**
  - a quoted value with spaces that starts with a name (`password: "DB_PASSWORD=<a b>"`) is sent;
  - a value that runs into a name followed by a getter's call or a quote gives no name back, so the next value is sent (`password=x,password=os.getenv("PW", "<it>")`): SMD-4858;
  - a value finding that starts inside a grown block keeps its own start, so the block is blanked in part, not refused: SMD-4857;
  - on one long line, each quoted value looks for the line's end: 1.6 MB of `DB_PASSWORD="x1 ` takes about 1.3 s to redact on main and `DB2_PASSWORD="x ` the same here (the shape SMD-4811 lists). A name with a digit is no whole word, so it no longer stops the quoted reading of the value before it: 4 MB of `PASSWORD2='a ` takes about 10 s here, 38 ms on main, which read no name in it;
  - the hook does not fold full-width or other compatibility characters (`PASSWORD２=<it>`, `ａ1password=<it>`), which the brain does.

**Follow-ups.**
- **SMD-4857:** a value finding inside a grown block keeps the block from being refused (review pass 2, run-it).
- **SMD-4858:** no name is given back from a value that ends in a getter's call or before a quote (review pass 2, run-it).
