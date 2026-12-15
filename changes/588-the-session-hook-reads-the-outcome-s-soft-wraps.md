# 588. The session hook reads the outcome's soft wraps (SMD-4543)

**What changed** (`recipes/session-capture-hook/lib/secrets.mjs`, `lib/episode.mjs`; 1.11.6).
- **A soft-wrapped view.** `softWrapped` reads a lone line break as spaces, one for each of its characters, so every offset is the text's own. A blank line is not a wrap and is kept.
- **`scanForSecrets(text, { softWrap: true })`** reads the named patterns once more over that view and returns the union with the text's own findings, a finding both see once. On the view, a quoted value's closing quote must be its own: at most one wrap from the value's start, no other quote before it, and no letter, digit or underscore after it. Otherwise an unclosed quote would run on to an apostrophe or a later quote, as review pass 1 found. The rule holds for every quoted value, the password rule's quoted branch included, which ends its value at its own close (review pass 2). A view's finding that fails it is dropped, and the text's own reading of that value stands. The 64-hex rule is left out of the view's pass: its `sha256sum` exemption wants its digest at the start of a line, which a joined line no longer is. The entropy scan reads runs no line break is part of, so it is read once.
- **`redactSecrets(text, { softWrap: true })`** blanks what either reading finds, where the text has it, its lines kept. A span crossing only a soft wrap is a value cut by the wrap, blanked, not a key block. It is a block only where key material in it grew over its block's lines, judged on that finding's own span.
- **The episode path:**
  - the outcome is blanked soft-wrapped;
  - the gate scans the outcome source soft-wrapped;
  - the model's excerpt scans its messages soft-wrapped.

  The prompts and the title are blanked on one line already. The rendered text's own scan reads as written, since the summary lists one prompt per line and joining those lines would join prompts.
- **1.11.6**, in `lib/hook.mjs` and `metadata.json`; the README's Testing list names the cases.

**Why.** SMD-3656's review pass 1 (secrets adversary) found that the password rule carries a quoted value to its closing quote only on its own line, and the outcome was blanked as written: a value a wrap cut was blanked to the wrap, and its second line sent. The ticket proposed blanking the outcome on one line, as the prompts are; the summary keeps the outcome's lines, though, so the outcome is read on one line where a wrap cuts it and blanked where the text has it, its layout unchanged.

**Held.**
- **The suite** passes under Bun: 1,097 assertions, four new.
  - **Outcomes:** three wrapped quoted passwords (`\n`, a short first word, `\r\n`) are blanked whole and pass the gate under redact, and are refused under refuse. A value a blank line ends keeps the next paragraph. A `sha256sum` line keeps its digest. A key block read soft-wrapped is still a block. A finding both readings see is one.
  - **Review pass 1's cases:**
    - an unclosed quote, one closed by `don't`'s apostrophe, and a mismatched pair keep the prose after them, as main kept it;
    - a wrapped value merged with a key token is counted as a redaction;
    - each entropy token still answers a scan without `every`, soft-wrapped or not.
  - **Review pass 2's cases:** an unclosed quote whose next line opens with `I'll`, a backticked value before a list, and a token-like value three wraps long are read as main reads them.
  - **The model's excerpt** is withheld for a wrapped quoted password, and sent for wrapped prose.
  - **End to end:** `prepare` and `--dry-run` on such an outcome leave none of the password in the payload or the output.
- **Sixteen mutants; fifteen fail the suite.** The sixteenth, a blank line read as a wrap, changes no outcome since review pass 2: the one-wrap bound holds every quoted value, so a value cannot cross a blank line either way. The view keeps blank lines as its meaning (a blank line is not a wrap). The fifteen:
  - the outcome blanked as written;
  - the excerpt read as written;
  - the gate reading the outcome as written;
  - the view's pass reading the 64-hex rule;
  - a CRLF not read as one wrap;
  - key material across a wrap no longer a block;
  - no dedupe of the two readings;
  - `redactSecrets` ignoring `softWrap`;
  - review pass 1's six:
    - the view's close not checked;
    - its letter-or-digit check;
    - its other-quote check;
    - its one-wrap bound;
    - a block judged by the merged span's reasons;
    - entropy tokens keyed by reason alone;
  - review pass 2's: the view's close judged from the class's stop, not the value's start.
- **A differential against main** (70e0a608), through the episode path, over 1,036,800 structured outcomes and 60,000 random ones: no finding main makes under refuse is lost, no fragment main does not send is sent, no episode main's gate passes under redact is refused, and no excerpt main withholds is sent. What the branch blanks that main sent is, every time, a quoted value with a lone line break inside it. Review pass 1's random outcomes, about 150,000, found the same. After its fixes the differential added unclosed and mismatched quotes and an apostrophe after the value, 2,488,320 structured outcomes in all, with the same four results. After review pass 2 it added a short word with an apostrophe after the wrap (`I'll`), a list after it, and values two and three wraps long: 3,732,480 structured outcomes, the same four results, and the branch blanks more than main only for a quoted value, its quotes paired, with one lone line break inside; an unclosed quote and a mismatched pair are read as main reads them. The same inputs on the head before review pass 2's fix widen unclosed and mismatched quotes too: 669,760 outcomes widened, against 309,760 after it.
- **Time:** 20,000 findings in one soft-wrapped outcome scan in 17 ms; a 105,000-character outcome of wrapped values redacts in 41 ms.
- `tsc --checkJs --noUnusedLocals` and `scripts/check-consistency.ts` pass.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | On the view an unclosed or mismatched quote ran on to a later quote or an apostrophe (`'Kp7m… user⏎and don't`), blanking lines of prose main sent | run-it | 870904b1 |
| 1 | A wrapped value merged with a one-line key token was judged a block by the merged span's reasons, blanked but never counted, so `--dry-run` said "secret scan: clean" above a marker | run-it | 870904b1 |
| 1 | Without `every` the dedupe collapsed every high-entropy token into one, on any scan, so a refusal named one of two | run-it | 870904b1 |
| 1 | The changelog said a quoted password, where only the assignment rule reads a wrap; `--password` and a credential's value with a short first line go out as on main | cold-read | 870904b1 |
| 2 | The password rule's quoted branch ends its value at its own close, so on the view the close check passed it trivially: an unclosed quote ran on across wraps to `I'll`'s apostrophe (`'<it>⏎I'll` lost the `I` and the line break), and a token-like value ran three wraps | run-it | da30d5d7 |
| 2 | The record said an unclosed quote widens nothing; a plural possessive's apostrophe one wrap away (`Users' keys`) still closes one, as main reads it on one line | run-it | da30d5d7 |
| 2 | `ownClose` sat between `softWrapped` and its docblock, and the record said "letter or digit" where the code refuses an underscore too | cold-read | da30d5d7 |

**Not taken.**
- **An apostrophe that reads as a close.** A plural possessive one wrap after an unclosed quote (`'<it> is set.⏎Users' keys`) closes the value there, as main reads such an apostrophe on one line (review pass 2).
- **A value more than one wrap long** is read as main reads it, cut at the first wrap (review pass 2).
- **A wrapped value under the flag and credential rules.** `--password "<ab>⏎<cd>"` and `API_KEY="<12 chars>⏎<rest>"` go out as on main: the flag rule needs six characters and the credential rule sixteen before any quote is read, as written or soft-wrapped (review pass 1).
- **The brain's copy.** `db/sensitivity.ts` reads a stored thought as written. A wrapped value that reached the brain before this release is read as before.
- **A value across a blank line**, or across a list of lines a quote never closes, is read as before: a blank line ends a paragraph, not a wrap.
- **The rendered text's scan** reads as written, so a wrapped value that reaches the text from elsewhere than the outcome is read as before. The prompts and the title are on one line already.
