# 606. The private copies of the sensitivity patterns in smart-ingest, the Chrome extension and gmail-smart-pull give way to the core's — they had drifted, and let provider keys reach a model, leave the browser and enter a pack untagged (SMD-4721)

### PR 1: smart-ingest, through the plugin SDK

smart-ingest refuses what the core marks restricted ([OB1 PR 928](https://github.com/MHarris-SgyMd/OB1/pull/928)).

**What changed.**

- **`server-portable/plugin-sdk.ts`** exports `restrictedIn(text)`: the label of the first restricted rule, in the core's table order, that `db/sensitivity.ts`'s `sensitivityOf` finds, or null. The SDK imports from `db/` for the first time. `plugins/README.md` names it beside `ctx.model.chat`.
- **`plugins/smart-ingest/index.ts`** drops `RESTRICTED` and its own `restrictedIn`, and refuses through the SDK's, before any model call as before. `extract`'s description and the README's troubleshooting entry say whose patterns they are, and that they are a denylist.
- **The server image** copies `db/sensitivity.ts` (`server-portable/Dockerfile`). `.dockerignore` already let it in for the runner image; its comment now names the server too.
- **`db/test-coordinator.ts`** reads the servers' import graph beside the passes' (`api.ts`, `preflight.ts`, `mcp-server/index.ts`; not the GUI's `serve.ts`, whose graph is its build output and reaches no `db/`), so the image's `db/` list is held to what the servers import too. The Dockerfile's and `deploy/compose.yaml`'s comments say so.

**Why.** Measured with bun against `sensitivityOf`: smart-ingest's seven rules missed `sk-ant-api03-…`, `sk-proj-…`, `xoxb-…` and an OpenSSH private-key block (its api_key rule `(sk-|…)[A-Za-z0-9]{10,}` stops at the first hyphen), so each reached the classifier model. They refused "order number 123456789 shipped" (`ssn_pattern`) and "build CI20261201 passed" (`passport_pattern`), which the core reads as standard. No check compared the copy with the core.

**The refusal moves both ways.** Beside the four keys, the core refuses JWTs, bearer tokens, a key or password in a URL, `token:`/`secret:` values with a digit, PINs, Amex numbers and any bare 64-, 96- or 128-hex run (a `sha256:`-labelled digest is spared, a bare commit id of 64 hex is not). It lets through what the old list refused loosely: a card number whose separators differ, an account number more than 80 characters from its word (the old window was 200), a password value that is a placeholder or a stopword, a bare nine-digit number and a letter-and-digits code.

**Held.** `server-portable/test-plugin-ports.ts`: `extract` refuses an Anthropic key 422 with `pattern: api_key`, no job and no model call (mutant: smart-ingest's old list put back — this row fails, alone); a table of the four keys and two notes reads each as the core does; the earlier rows (an id, a passport, an account number and its word, a key, a card, a password) hold unchanged on the core's patterns. `db/test-coordinator.ts`: the server image copies every `db/` module the servers import (mutant: drop the Dockerfile's `COPY db/sensitivity.ts` — the row fails, naming it).

**Review passes.**

| Pass | Finding | Caught | Fix commit |
| -- | -- | -- | -- |
| 1 | The drift table's second clause compared `restrictedIn` with the `sensitivityOf` it is built on, so it could not fail | cold read | `ed662f963` |
| 1 | The core's slow rules now run on the REST core's request path, and `credential assignment` misses a key after about 20 KB of `a_` | run-it | not taken, below |

**Not taken.** Running the check off the REST core's event loop. Some of the core's rules are quadratic on a long run without spaces: 100,000 characters of `token=` or `a_` held the loop 0.5–1.7 s a call, measured under load, a write key's call. And JSC's backtracking budget makes `credential assignment` answer no match after about 20 KB of `a_`, whatever follows. Neither lets through anything the old list refused. The maintainer chose to ship the leak's fix now and fix the rules where they live (SMD-4663, SMD-4704, SMD-4714 — the 20 KB shape added there).

### PR 2: the Chrome extension, generated from the core

The extension's patterns are generated from the core's, and check 58 holds its reader to the core's verdict.

**What changed.**

- **`scripts/gen-sensitivity-patterns.ts`**, new, renders `integrations/chrome-capture-extension/data/sensitivity-patterns.json` from `db/sensitivity.ts`: the fold (the core's `FOLD_FORM`, and the hidden-character class written as `\u{…}` escapes, so no invisible character enters a tracked file), the URL blanking, each restricted rule (`PATTERNS.restricted`, then `SECRET_SHAPES`, the hex-key rules marked `urlBlind`) and each personal rule. The `d` flag is dropped; nothing else needed translating. It also holds `SENSITIVITY_PROBES`, at least one text for every rule of the core, and `sensitivityProblems`, which loads the extension's reader in a VM over a given file and lists each probe it judges otherwise than `sensitivityOf`, each rule no probe meets, and each rule with a global or sticky flag.
- **`db/sensitivity.ts`** exports `FOLD_FORM`, `HIDDEN_RANGES`, `URL_BLANKS` (the blanking's two rules, now one list `blankUrls` reduces over) and `URL_BLIND`, for the generator. The core's verdicts are unchanged.
- **`lib/sensitivity.js`** reads the file as `sensitivityOf` reads its patterns: the text normalized as the file says, the hidden characters dropped, the `urlBlind` rules run over it with URLs and base64 payloads spaced out, the first restricted rule's label alone, else every distinct personal label. Before, it read the raw text and listed every restricted label.
- **Check 58** (`scripts/check-consistency.ts`): the committed file is what the generator renders, and `sensitivityProblems` finds nothing. Its probe: the rendered file with the core's first rule dropped must fail.
- **The extension** is 0.7.1 (`manifest.json`; `metadata.json` 1.2.1), and its README says where the file comes from.

**Why.** The extension's file held seven restricted rules, the same as smart-ingest's list (SMD-4721 PR 1), with unbounded `.*` for the account-number pair. Main's reader over main's file judged 38 of the 56 probes otherwise than `sensitivityOf` (37 by tier): `sk-ant-…`, `sk-proj-…` and `xoxb-…` keys and an OpenSSH key block left the browser, and "order number 123456789 shipped" was refused.

**Held.** Check 58. Mutants: drop `SECRET_SHAPES`' last rule (nostr) in `db/sensitivity.ts` — the round-trip fails; give it a `g` flag — the flag row fails; in `lib/sensitivity.js`, skip the fold, read the personal rules first, drop the base64 blank, or run the `urlBlind` rules last — each fails a probe. In Chrome 158, headless, over the generated file: all 48 rules compile, no warning, and the reader gives `sensitivityOf`'s verdict on all 56 probes (check 58 runs the reader under Bun; Chrome is V8).

**Review passes.**

| Pass | Finding | Caught | Fix commit |
| -- | -- | -- | -- |
| 1 | No probe held a personal marker and a key together, so a reader reading the personal rules first passed | mutant | `5414963c4` |
| 1 | No probe met the base64 blank, and none pinned the hex rules' place in the order | mutant | `5414963c4` |
| 1 | Nothing refused a global or sticky flag on a core rule, which would make both readers keep state between texts | cold read | `5414963c4` |
| 1 | The fold's form was written in the file but hard-coded in the reader and the generator | cold read | `5414963c4` |

**Not taken.** The core's rules are quadratic on a long run without spaces, as SMD-4704 and SMD-4714 record; in Chrome 158, 100,000 characters of `a_` took 11 s in the reader and of `--a-` 2.7 s, against 6 ms for prose. V8 has no backtracking budget, so the browser finds a key after such a run where the core's JSC can miss it. A capture is the user's and runs in the service worker, off any page; the fix stays with the rules (SMD-4663, SMD-4704). A rule the browser cannot compile is skipped with a warning; all 48 compile in Chrome 158. The file stays in `web_accessible_resources`, as before, though the service worker alone reads it.

**Tidied while the files were open.** The generator's docblocks name what it exports and every problem it lists, its two file paths sit together and it uses its own `flagsOf`; check 58's docblock and the reader's header keep their files' wrap, and the reader's `compileOne` sits beside `compileGroup`.

### PR 3: gmail-smart-pull, importing the core

gmail-smart-pull's tagger imports the core, and check 58 holds it to the core's verdict.

**What changed.**

- **`recipes/gmail-smart-pull/scripts/lib/sensitivity.mjs`** imports `sensitivityOf` and `sensitivityText` from `db/sensitivity.ts`. `detectSensitivity` keeps its `{ tier, reasons }` answer: a text the core restricts is restricted with the core's label; any other is personal by the core's personal labels, then `email` and `phone` (`CONTACT_PATTERNS`, the recipe's own, read over the folded text), else standard. The unused `tierRank` goes.
- **The recipe runs under Bun** (the maintainer's call, 2026-12-01: the core is TypeScript, which Node 18 cannot import): `pull-gmail.mjs`'s shebang and usage, the README's commands and requirements, and `metadata.json` (1.1.0) say so, and that it runs from a checkout.
- **Check 58** holds the tagger, through `recipeSensitivityProblems`, to a fixed answer for every probe: a text the core restricts, the core's labels alone; any other, the core's personal labels and then the probe's own contact reasons (`CONTACT_PROBES`: an email alone, a phone alone, an email beside a health reading, an email beside a key; no other probe holds one), personal exactly when there are any. The contact reasons are the check's, not the module's. Its probes: a tagger reading everything standard, and one adding an email where none is, each fail. Check 54 drops the two "fork" entries the old tagger and README held.

**Why.** The recipe's fifteen restricted rules missed `glpat-…` and a spaced SSN, read a bank number before its word as a phone number, and refused "order number 123456789 shipped". Over the 60 probes, main's tagger gave another answer on 50.

**The pack moves both ways.** It now restricts what the core does (JWTs, bearer tokens, keys in a URL, PINs, raw hex keys among them), and no longer restricts a bare nine-digit number or a letter-and-digits code. A record holding only an email address or a phone number stays personal, as before; one holding only the old vocabulary markers ("medical", "therapy", "income", "debt") is standard unless a core rule meets it. Recipes are vendored code, outside the version contract (MAINTAINING.md, "Versioning"), so the move off Node is a `minor`, with its **Upgrading:** line.

**Held.** Check 58's recipe row. Mutants, each failing it: main's tagger (50 probes), an email added where none is, the old `health_signal` marker brought back, contact reasons on a restricted text, the phone rule dropped. `bun pull-gmail.mjs --help` answers under Bun, from any directory.

**Review passes.**

| Pass | Finding | Caught | Fix commit |
| -- | -- | -- | -- |
| 1 | The recipe row took its allowed contact reasons from the module and held no text to standard, so a tagger adding an email everywhere, or bringing back a vocabulary marker, passed | mutant | `a20494cd1` |

**Not taken.** `atomize-text.mjs`'s Windows advice (PATHEXT, `EINVAL` on a `.cmd`) describes Node's spawn; Bun's on Windows is untested here, and the advice may not match it. The prompt goes in on stdin, so nothing is injected either way.

**Tidied while the files were open.** The tagger's header and the README say what is tiered (a record's subject with its body or atom) and that the contact markers sit beside the core's rules; check 58's docblocks name its second self-probe; the generator's header names the recipe and its third export; two types sit by their one user.

**Follow-ups.** The consolidation workers' dead copies go with SMD-3319.
