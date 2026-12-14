# 642. A URL's password with no user before it — blanked by the hook, refused by the runner's gate, and restricted in the brain (SMD-4718)

**What changed** (`recipes/session-capture-hook/lib/secrets.mjs` and `db/sensitivity.ts`, the same in both; hook 1.13.5).
- **The user may be empty** (work item 1). The rule was `:\/\/(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:(?<v>(?!\[)[^\s/]{4,})@`; its user is now `[^\s/:@]*`. The value's `(?!\[)` guard still turns down a placeholder and the hook's own marker, so a blanked `redis://:[redacted:url with a password]@h` is clean to a second scan: the user cannot hold the `:`, so the only reading left starts the value at the `[`.
- **A scheme may follow `_`** (work item 2, decided). The scheme's `\b` became `(?<![a-z0-9])`: a letter or a digit before it still makes no scheme (`1https://`), and a `_` before it no longer stops one, as SMD-4663 already lets a credential's name follow `_`. No transcript on the maintainer's machine has such a URL outside this ticket's and SMD-4663's tests, so the choice costs nothing found; it closes the gap the ticket named.
- **The Chrome capture extension's** `data/sensitivity-patterns.json` is regenerated from the brain's table (check 58), extension 0.7.5.
- **The runner's gate** needs no change: it scans each commit's added lines with the hook's `scanForSecrets` (`live-run.ts`), so it refuses such a URL from this hook on.
- The comment above the rule says why, in both tables. The hook's README names the new tests.

**Why.** On main (1.13.4), with a made-up password:

| Text | Hook | Runner's gate | Brain |
| --- | --- | --- | --- |
| `postgres://user:zq8pw1234@db/x` | blanked | refused | restricted |
| `redis://:zq8pw1234@cache:6379/0`, `rediss://:…@host:6380/0`, `postgres://:…@db/x` | **sent** | **passed** | **standard** |
| `redis://:only-password-1234@cache:6379` | **sent** | **passed** | restricted (`password_value`) |
| `ab_postgres://admin:zq8pw1234@db/app` | **sent** | **passed** | **standard** |

**Held.**
- **The hook's suite:** 1,278 assertions, three new; one older probe moved (below).
  - Sixteen texts are redacted to their exact text, and each result is clean to a second scan: the ticket's three URLs, one after `REDIS_URL=`, a scheme after `_` with a user and without one, a password with a `:` in it (review pass 1), a scheme in capitals (review pass 2); and `1https://`, a bare `://`, a password of three characters, a placeholder (`[YOUR_PASSWORD]`), an IPv6 host, two URLs with no password, and a path's `name:digits@` after a host (`https://host/path/a.ts:1234@v2`, review pass 2), left whole. Each is one line, so the soft-wrapped view the test also reads is the same text.
  - A session whose prompt holds `redis://:<pw>@…` and whose outcome holds `rediss://:<pw>@…` is prepared and sent with both passwords blanked, neither in the payload.
  - 400 KB of `x_y://:p`, of `redis://:`, or of schemes glued after a digit, then `redis://:<pw>@cache:6379`, is read by the rule in under 50 ms, and the password is found at its offset, the only match. A reading over 50 ms is taken once more and the faster kept, and the first slow shape ends the test.
  - **SMD-4663's probe of where a scheme starts** listed `_https://user:<pw>@h` as no URL; it now lists it as one, the decision above. Its other cases are unchanged.
- **`db/test-live.ts` [51]:** the same for the brain's table. Eight URLs restrict their text under the copied rule's label alone, three of them added by the review passes (a scheme after `_` with no user; a password with a `:` in it, whose span the copied rule must read whole; a scheme in capitals), and the five others stay standard; the 400 KB texts are read by the copied rule in under 50 ms and restricted by `sensitivityOf` in under 0.5 s. Main's `db/sensitivity.ts` fails both (run alone).
- **Mutants** of the rule, twelve, each run against the whole hook suite and, on a scratch copy of the brain's table, [51]'s new block:
  - a user that may hold a `:` (`[^\s/@]*`) gives every first-commit text the same span, and passed both; it sends `ab:` from `redis://:ab:cd1234@h`, and now fails both (review pass 1);
  - main's rule; an empty user with `\b` kept; a scheme after `_` with a user still needed; a digit allowed before the scheme; no boundary before it at all; no placeholder guard; and a password of one character each fail a new hook assertion and the new [51] block;
  - a user that may hold `/` and `:` reads each `://` to the line's end, and fails both 400 KB tests;
  - a user that may hold `/` but not `:` (`[^\s:@]*`), and the rule without its `i` flag, passed both; the first blanks `1234` in `https://host/path/a.ts:1234@v2`, the second sends `REDIS://:<pw>@CACHE`, and each now fails both (review pass 2);
  - the scheme read forward from each letter, as before SMD-4663, fails SMD-4663's own 400 KB tests in both suites.
- **The runner's gate**, wired as `live-run.ts` wires it, refuses a diff that adds `REDIS_URL=redis://:<pw>@…`, `url: rediss://:<pw>@…` or `DSN = 'postgres://:<pw>@…'` (`added: url with a password`); main's scan passes all three.
- **A regression diff against main.** It compared every finding of the hook's scan, with and without the soft-wrapped view, and `sensitivityOf`'s tier and labels, over every transcript on the maintainer's machine (5,933 files, 1,312,948 texts) and every repository file (1,989 texts, read again after review pass 1). No finding was dropped and no tier lowered. Every difference is one of these:
  - **A finding added** (transcripts 152, repository 51, in each view): each a `url with a password` whose user is empty (transcripts 105, repository 42), whose scheme follows `_` (40 and 6), or both (7 and 3). Every repository one is in a file about this rule: the two tables' comments, the two suites, this record and SMD-4663's. Every scheme after `_` in the transcripts is one of these tests' texts.
  - **A tier raised** (transcripts 20, repository none): standard to restricted, each under `url with a password` alone.
- `scripts/check-consistency.ts` (check 58 holds the extension's regenerated copy) and `db`'s typecheck pass.

**Measured after.** Bun 1.4.3, a process per shape. The rule alone, in both tables, on 400 KB and 4 MB of `_`-joined words, `redis://:`, a digit then 400 KB of letters then `://`, `1aaaa…://:zzzz@h/` repeated, one `x://:` before a 4 MB value with no `@`, `a.b-c+d.` and `x_y://:p` repeated: 0 to 1 ms at 400 KB and at most 5 ms at 4 MB; the hook's whole scan at most 95 ms at 4 MB.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | A user that may hold a `:` passed every new test, and sends the start of a password with a `:` in it | cold read | review pass 1 (`redis://:ab:cd1234@h` in both suites, its span in [51]) |
| 1 | [51] had no URL with no user and a scheme after `_` | cold read | review pass 1 |
| 1 | The README said each URL was blanked in a prompt and in the outcome, where only two are taken through a session end to end; SMD-4663's assertion still said a scheme starts where it did; the record named too few repository files, said a placeholder in angle brackets is blanked whole, and had no title of the form the index reads | cold read | review pass 1 |
| 1 | A placeholder or reference as a URL's password, now in Redis's form too, is blanked, restricted and refused by the runner's gate | cold read, run-it | SMD-4865 |
| 1 | A password with a raw `/` in it is sent, with a user or without, and the trim sends a password's trailing punctuation | run-it | SMD-4864 |
| 2 | A user that may hold `/` but not `:`, and the rule without `i`, passed every test: no URL had a `/` before `:<pw>@` or a scheme in capitals | cold read | review pass 2 (`https://host/path/a.ts:1234@v2` and `REDIS://:<pw>@CACHE` in both suites) |
| 2 | The 400 KB test's comment said it showed the user stops at a `/`; the record said the URL blanker stops at the marker's `]`, and that the one-line texts were read in two views | cold read | review pass 2 |

**Tidied while the files were open.** A phrase of the rule's comment in both tables, one lookup of the rule's source in [51] where there were two, and three sentences here. No behaviour changed.

**Not taken.**
- **A placeholder or a reference** as the password (`redis://:${REDIS_PASSWORD}@redis:6379`, `redis://:<password>@host`, `redis://:****@cache`) is read as a password, as `postgres://user:${PW}@host` already was on main: the guard turns down only a value that starts with `[`. The hook blanks it and the trim leaves its `}` or `>` after the marker (`redis://:[redacted:url with a password]>@host`), the brain restricts it, and the runner's gate refuses a branch that adds one, as it does this change's own tests and docs: SMD-4865.
- **A password with a raw `/` in it** (`redis://:ab+c/d9Qz==@cache`) is still no URL, with a user or without, and a password's trailing `;:` or `).` is still trimmed off and sent: SMD-4864.
- **A URL with no host and a port** (`http://:8080?email=user@example.com`, `ws://:9000@foo`) is now read as one with a password, as `http://localhost:8080?email=user@example.com` already was on main.
- **A URL's password blanked can now refuse an episode.** In `pull https://:<pw>@h/blobs/<64 hex>`, which main sent whole, the password is blanked, the hook's URL blanker (`https?://…`) stops at the first space in the marker, and the 64-hex id in the path is then read as a key, so the backstop refuses the episode, as it already did with a user (the hook's suite tests that case).
- **The hook's URL blanker** still starts a URL at a word boundary (`\bhttps?://`), so a hex id in the path of `_https://host/<hex>` is still read as a key, as on main.
- **A scheme glued after a digit** (`1https://`) is still no URL: a letter or digit before a scheme says it is part of a word. (A digit inside one, `x2redis://`, makes it a scheme of its own, as on main.)

**Follow-ups.**
- **SMD-4864:** a password with a raw `/` in it, and the punctuation the trim drops from its end, are sent (review pass 1, run-it).
- **SMD-4865:** a placeholder or a reference as a URL's password is blanked, restricted and refused by the runner's gate (review pass 1, cold read and run-it).
