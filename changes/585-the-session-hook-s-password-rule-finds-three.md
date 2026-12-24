# 585. The session hook's password rule finds three shapes it let by (SMD-4542)

**What changed** (`recipes/session-capture-hook/lib/secrets.mjs` and `db/sensitivity.ts`, the same literal; 1.11.5). The `password assignment` rule:
- **A second keyword is no value.** The value may not itself be a password keyword followed by `:` or `=`. In `password: password = Tr0ub4dor3x` the match moves to the second keyword and takes its value; before, it blanked the keyword and left the value.
- **A getter's call is stepped over to its default.** In `os.environ.get("X", "<it>")`, `getenv(…, …)`, `env.get(…, …)` or `ENV.fetch(…, …)`, the default is the value when it is a quoted literal closed by its own quote's partner, then `,` or `)`. Before, `os.environ.get(` was blanked and the default after it sent. A nested call, an expression, a bare name or unpaired quotes as the default (`getenv("A", getenv("B"))`, `"<it>" + SUFFIX`, `DEFAULT_PW`) is read as before, the call blanked. The call's receiver is dotted names of letters (`os.`, `process.`), so a password glued onto the getter (`<it>getenv(`) is not taken for one.
- **A reference is still a value, as on main.** `process.env.X`, `os.environ[…]`, a getter's call with no default or a short one, and `${…}` are blanked as before. So a line like `password = process.env.X || "<it>"` is still found: refuse refuses it and the model's excerpt is withheld, though under redact the fallback goes out as on main. The one exception is a getter's call whose default is already a whole redaction marker, the argument's last: it is no value, or the second scan would find the call once the first had blanked its default. A marker with more after it in the argument, or one left unclosed, does not make the exception.
- **A quoted value that reads as a token runs to its closing quote** on its line, spaces and all, though its first word is under six characters: it has a digit, no whole word of three letters or more, and does not start at a placeholder's `{`, `<` or `$`. Before, `password="Kp7m Wq2z R9x"` was never found, since the value had to start with six characters. Quoted prose and a placeholder (`"Enter your password"`, `"<your password>"`, `"*** ***"`, `"{{ db_pass_2 }}"`) are read as before. The branch applies only after an opening quote, so unquoted prose with a quote later on its line is read as before too.
- **What is kept:** the six-character floor of an unquoted value, a `[…]` placeholder as no value, and SMD-4506's prose (`Password: XYZ-1234 (reset flow)`), blanked as before and no more.
- **`db/sensitivity.ts`** copies the table rule for rule, and `db/test-live.ts` holds the two equal. The brain's copy already marked the second keyword's and the getter's lines restricted, through the call or the keyword the rule blanked, and a quoted value after `password` or `DB_PASSWORD` through its own password rules. What it newly marks restricted is a quoted value with a short first word after a prefixed keyword: `PGPASSWORD="Kp7m Wq2z R9x"`, `DBPASSWORD=…`.
- **1.11.5**, in `lib/hook.mjs` and `metadata.json`; the README's Testing list names the cases.

**Why.** SMD-3656's review pass 1 (secrets adversary) found all three shapes on main, each sending a password to the brain in a listed prompt or the outcome. The second shape is a realistic code line. The second keyword's case defeated the gate as well: once the keyword is a marker, the second scan is clean.

**Held.**
- **The suite** passes under Bun: 1,093 assertions, five new.
  - **Each shape** (with `os.getenv(…, …)` as a second getter) is blanked in a prompt and in the outcome.
  - **Unquoted short words** with digits and a quote later on the line (`the password: ab12 cd34 "x" later`) are not blanked: the quoted branch needs an opening quote.
  - **End to end:** `prepare` and `--dry-run` on a transcript carrying all four leave none of the passwords in the payload written or the dry run's output.
  - **Review pass 1's cases:** four `${VAR:-<pw>}` defaults are blanked. Seven quoted prose and placeholder lines are kept, and refuse nothing under refuse.
  - **Review pass 2's cases:** three placeholders with a digit inside their delimiters (`"{{ db_pass_2 }}"`, `"<pw 1>"`, `"${ PW1 }"`) join them.
  - **Review pass 3's cases:** four reference-led lines with a fallback after them (`process.env.X || "<it>"`, `os.environ.get("X") or "<it>"`, under `password`, `PGPASSWORD` and `POSTGRESPASSWORD`) are found and refused under refuse. A password glued onto a getter is blanked.
  - **Review pass 4's cases:**
    - a value that only begins with a keyword (`password: Password-2024!`) is blanked;
    - `Deno.env.get(…, …)` and `ENV.fetch(…, …)` are stepped over to their defaults;
    - a quoted value stops at its line's end;
    - the second scan passes a getter's blanked default;
    - a marker with more after it, unclosed or unquoted (review pass 6) does not hide the call.
  - **Review pass 5's cases:** three secret-free lines with a nested or expression default (`os.getenv("DB_PASSWORD", os.getenv("PGPASSWORD", ""))`, `"changeme" if DEBUG else None`, `DEFAULTS["password"]`) pass the second scan, so redact sends them as main did.
  - **Review pass 6's cases:** two bare-name defaults with more after the call (`os.environ.get("DB_PASSWORD", DEFAULT_PASSWORD).encode("utf-8")`, `getenv("PW", DEFAULT_PW),host="db")`) and a default whose quotes do not pair pass it too.
- **Nineteen mutants each fail the suite:**
  - the second-keyword lookahead;
  - the getter's default (which fails one of SMD-3656's withheld-excerpt cases too);
  - the reference exclusion put back;
  - the quoted branch;
  - `${` excluded again;
  - the quoted branch's digit guard, its word guard, its placeholder-delimiter guard, and its opening-quote lookbehind;
  - the marker exclusion, without which `prepare` and `--dry-run` refuse the getter's blanked line on the second scan;
  - the getter's receiver widened back to any word characters;
  - review pass 4's five:
    - the second-keyword lookahead without its separator;
    - `env.get` and `ENV.fetch` not stepped over;
    - the quoted branch's value crossing a line;
    - the marker exclusion back to a marker's start;
    - the marker's quotes optional again (review pass 6 made them required);
  - review pass 5's: the step-over without its default-ends-the-argument lookahead;
  - review pass 6's two: a bare-name default stepped over again, and the default's closing quote of any kind.
- **The brain's copy:** the table equals the hook's. The near-miss samples `db/test-live.ts` holds standard keep their tiers, and `POSTGRES_PASSWORD=hunter2` is still restricted. Every input review pass 1 tried gets the tier it gets on main, `${…}` defaults and quoted placeholders among them. Review pass 3 ran both copies against main's over 113,000 structured inputs (keyword, separator, value, suffix) and 200,000 random lines of space-separated tokens. No input main finds is missed, nothing main blanks is sent, and no input's tier in the brain drops. The same differential compares the hook's second scan under redact: no input main's second scan passes is refused (review pass 5 added that column; on the head before its fix it counted 1,620 structured inputs). Review pass 6 widened the structured inputs to 195,000, with bare-name defaults, tails after the call and unpaired quotes; on the head before its fix they counted 4,680 refused, and none after it. Review pass 4 ran 2.17 million structured getter and quoted inputs and found the same, but for text that already carries a whole marker as a getter's default and the contrived shapes under Not taken. Over 200,000 more random lines with the tokens glued together, the one input lost is a second keyword with an empty value (`password='PGPASSWORD="`). Checked without a database against `db/test-live.ts`'s own lists; `./db/ci-parity.sh` runs the row itself.
- `tsc --checkJs --noUnusedLocals` and `scripts/check-consistency.ts` pass.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The reference exclusion took `${`, so a password given as a `${VAR:-<it>}` default (`POSTGRES_PASSWORD: ${PG_PW:-<it>}`) went to the brain where main blanked it, and the brain's copy read it standard | run-it | a8aa2cb6 |
| 1 | The quoted branch blanked quoted prose and placeholders main kept, which refuses whole episodes under refuse and marks the placeholders restricted in the brain for good | run-it | a8aa2cb6 |
| 2 | The quoted branch still blanked a placeholder with a digit inside its delimiters (`"{{ db_pass_2 }}"`, `"<pw 1>"`, `"${ PW1 }"`), which the brain's copy marked restricted though its own placeholder rule skips a value starting `{`, `<` or `$` | run-it | 99dafbeb |
| 3 | The reference exclusion left a reference-led line with a fallback (`password = process.env.X \|\| "<it>"`) with no finding, so refuse sent it whole, the model's excerpt carried it, and the brain read `PGPASSWORD=process.env.X` standard where main held all three back | run-it | 511a28c6 |
| 3 | The getter's `[\w.]*` receiver took a password glued onto the getter (`<it>getenv("X", "<d>")`) as the call's receiver, and only the default was blanked | run-it | 511a28c6 |
| 3 | The suite's unquoted-prose case had no digit, so it passed with the opening-quote lookbehind removed | mutant | 511a28c6 |
| 3 | The record said every input kept its brain tier and that the brain newly marked all three shapes restricted; the first was false (the reference exclusion's drops, above) and the second true only of a quoted value after a prefixed keyword | run-it | 511a28c6 |
| 4 | The marker exclusion took any default that began `[redacted:`, so `PGPASSWORD=os.getenv("X", "[redacted:x]<it>")` had no finding and the brain read it standard where main found it and read it restricted | run-it | 9b02f3f2 |
| 4 | Four mutants survived the suite: the second-keyword lookahead without its separator (`password: Password-2024!` then went out), `env.get` and `ENV.fetch` not stepped over, the marker's quote required, and the quoted value crossing a line | mutant | 9b02f3f2 |
| 5 | The step-over took any default after a quoted first argument, so a nested or expression default was half-blanked (`os.getenv("A", [redacted:…]"B", ""))`) and the second scan refused the episode under redact, where main sent it: secret-free lines such as `os.getenv("DB_PASSWORD", os.getenv("PGPASSWORD", ""))` among them | run-it | bc904ca4 |
| 6 | A bare-name default (`getenv("X", DEFAULT_PW).encode("utf-8")`) let the value run past the call's `)`, so the marker ended no argument and the second scan refused the secret-free line under redact, where main sent it | run-it | fea8df71 |
| 6 | A default whose quotes do not pair (`"X", “<it> hunter")`) was stepped to, and its blank stopped short of or ran past the default, a line the second scan refused | run-it | fea8df71 |
| 6 | With the marker's quotes optional again the suite passed, though an unquoted marker in stored text (`getenv("X", [redacted:x])`) would then hide the call the brain finds on main | mutant | fea8df71 |

**Not taken.**
- **`$VAR` and `${…}` as references.** The rule matches case-insensitively, so a `$`-led word reads as a reference in any case, and a real password like `$ecr3tPass` would go out. A `${…}` exclusion sent a default's password (review pass 1). Both stay values, as on main.
- **Values contrived to look like a second keyword** go out where main blanked them, as review pass 1 found:
  - one ending in `password` before a `:` or `=` (`Secretpassword:99`), which the brain reads standard after a prefixed keyword (`PGPASSWORD=Secretpassword:99`) where main read it restricted (review pass 4);
  - a second keyword whose own value is under six characters or starts with `[` (review pass 3).

  The `\b` after the keyword keeps the realistic neighbour blanked: `passwordX9!`.
- **Text that already carries a whole marker as a getter's default** is read as no value in both copies, so the brain reads a stored `PGPASSWORD = os.getenv("X", "[redacted:…]")` standard where main read it restricted. A fallback after it (`… or "<it>"`) is not found there either. Such text has been through a redaction already: from the raw line, main's hook sent that fallback too, and main's brain read the stored line standard (review pass 4).
- **A getter's default in other shapes** goes out under redact as on main, the reference blanked and the default sent; it is still found, so refuse and the model's excerpt hold it back. Only the call's second argument is stepped to, so these are missed:
  - `os.environ.get("X") or "<it>"`, `process.env.X || "<it>"`, `?? "<it>"`;
  - a default named by keyword, whose `default=` is blanked and the value sent;
  - a nested first argument, curly quotes in the call, and `ENV.fetch("X") { "<it>" }`;
  - a nested call or an expression as the default (`getenv("A", getenv("B", "<it>"))`, `"<it>" + SUFFIX`), whose outer call is blanked (review pass 5), and an unquoted literal or one whose quotes do not pair (review pass 6).

  `System.getenv("X")` without a default is still blanked as the value, as on main. Stepping past a fallback to its literal was not taken: a `||` or `or` chain has many shapes, and each would need its own exclusion and its own second-scan guard.
- **Short quoted prose with a digit** is blanked where main kept it, as review pass 2 found: `"8 to 64"`, `"v2 or v3"`. Telling it from a password with short words would take a dictionary, and such a line beside a password keyword is rare.
- **A value is judged up to its first apostrophe.** The guards read no further, and the blank then runs on to the closing quote, so `"8 to 64 I'd say"` is blanked whole where main kept it (review pass 2). Such a line is blanked more than on main, never less.
- **A quoted value across a line break** is SMD-4543's, the outcome blanked as written.
