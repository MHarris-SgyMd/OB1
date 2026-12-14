# 601. The secret scan finds a hex key of 96 or 128 digits and a Nostr secret key, in the session hook and in the brain's copy of its rules; a BIP-39 mnemonic is left to a ticket of its own (SMD-4592)

**What changed** (`recipes/session-capture-hook/lib/secrets.mjs` and `db/sensitivity.ts`'s copy; hook 1.12.1).
- **A hex key of 96 or 128 digits** (a 64-byte secret, an expanded ed25519 key), bare or `0x`-led. It has a rule of its own, beside the 64-hex rule, so that rule's name and marker stay as they were. It reads as the 64-hex rule does:
  - a URL is an address, not a key (URL-blind);
  - a `sha512sum` or `b2sum` line, `<hex>  file`, stays a digest, and is read on the text as written, not its soft-wrapped view (line-bound);
  - a key-shaped run on the next line makes it a block, refused, where a capitalised word does not (key material, as SMD-4588 reads a 64-hex line).

  Unlike the 64-hex rule, no letter, `_` or `-` before it spares it, so markdown's `_<hex>_` and `privkey_<hex>` are found; only a hex digit before or after it does, so a longer run is never cut into one (review pass 3).

  A digest is no key after `sha384:`, `sha512:`, `SHA-512=` or `--sha512`, in any case, or in a sum line of the outcome (a prompt is flattened onto one line, so a sum line in it is blanked, as the 64-hex rule blanks its own). Its other spellings are read as a key, as the 64-hex rule reads its own: BSD's `SHA512 (file) = <hex>`, OpenSSL's `SHA2-512(file)= <hex>`, the binary-mode `<hex> *file` (SMD-4662).
- **A Nostr secret key:** `nsec1` and 58 bech32 characters, in any case. It is single-case, so the entropy rule's mixed-case test never passed it. Nothing at either end spares it: markdown's `_nsec1…_`, `key_nsec1…` (review pass 1) and a plural glued after it, `nsec1…s` (review pass 3), are found.
- **The brain** reads both rules in its copy of the table, as restricted.
- **The README** names both in the scan's list, says no rule reads a mnemonic yet, and names the hex runs that are no key.

**Why.** The hex rule read exactly 64 digits, and the entropy rule skips hex, so a 128-hex key went to the brain whole. A Nostr secret key had no rule at all, and it is an account's master secret. SMD-4588's review pass 2 found the gap.

**What was measured.** Runs of hex digits and letters, and the first Nostr rule (lower case, a word boundary at each end), over every transcript on the maintainer's machine: 5,162 files, 3.6 million lines. "Said" is the prompts and the assistant's text, which is what the hook scans; "tool" is tool output, which it does not.

| Run | In said | In tool output |
| --- | --- | --- |
| 96 hex digits | 0 | 0 |
| 128 hex digits | 0 | 10, each a test fixture |
| More than 128 hex digits | 126: `ioreg`'s EDID and ElementData dumps, feature-flag blobs, cache seeds and salts | 19: Google signed-URL signatures |
| 48 hex digits | 17: one device id | 40: passwords, which the password rule reads |
| 40 hex digits | 1,770: commit shas | 46,225 |
| 32 hex digits | 50: page, call and trace ids | 2,741 |
| `nsec1` and 58 bech32 characters | 0 | 0 |

So only the lengths no said text holds are read: 96 and 128.

**The mnemonic, left to SMD-4669.** The ticket asked for a decision on a BIP-39 mnemonic rule. Two designs were built and reviewed here, and each was wrong:
- **A regex** of twelve or more list words, white space between, no checksum:
  - It missed a markdown list, a JSON array, quoted words, a table's row and most numberings.
  - It read twelve list words of prose as a key. Prose forms such runs: `you can also just run this test again then check what output` is twelve.
- **Code with a checksum,** in review pass 1: runs of twelve to thirty-six list words, gaps of at most sixteen letter-free characters, a half-distinct window whose checksum holds, and a budget of checksums.
  - It missed a phrase inside a run of more than thirty-six list words: two wallets, or a `Word 1:` card, since label words like `word`, `seed` and `account` are on the list.
  - It missed a phrase one typo, swap or word off, and HTML or deeply nested layouts.
  - It read lists of everyday nouns as mnemonics. A markdown list of twenty-four of them refused the episode 224 times in 300, since a long run has many windows and one in sixteen holds.
  - The list's own storage, the tests' samples and a redaction marker ending in a list word read as mnemonics too.

The trade between finding near-valid phrases in any layout and sparing lists of nouns is a decision of its own, with its own measurement, so the maintainer took the mnemonic out of this ticket (review pass 2). Both designs and their tests are in this branch's history (fdec0fe6, 1142a85d), and the reviews' findings in SMD-4669.

**Held.**
- **The hook's suite:** 1,173 assertions, twenty-eight new.
  - Each rule caught on its probes: a hex key bare, `0x`-led, upper case, before two spaces mid-sentence, in markdown's underscores, after `privkey_` or `seed-`; a Nostr key in either case, in markdown's underscores, after a name, with a plural glued after it. Each is blanked to a text the scan finds clean.
  - Each kind of key blanked in a prompt and the outcome with the gate passing, and the model's excerpt withheld: bare, in markdown's underscores, glued to a name, and a hex key before a blank line (SMD-4546's case, for the 96/128 rule).
  - The 96/128 rule's three set memberships, each by a case: a 128-hex id in a URL's path clean, a `sha512sum` line in the outcome a digest, a key-shaped run under the key a block.
  - Clean: a SHA-512 or SHA-384 digest in the exempt spellings, a hex run of 100 or 130, a Nostr public key, a key one character short, one with a character outside bech32.
- **All twenty mutants of the two rules fail the suite.** Each undoes one piece:
  - the 96/128 rule: the rule whole, each length, each digest exemption, the run's end, each of its three set memberships, its case, its sum gap read across a blank line, the 64-hex rule's letter lookbehind put back;
  - the Nostr rule: the rule, its case, its length, its prefix, its charset, a guard against a letter glued after it, a word boundary before it.
- **`db/test-live.ts` [51]:** the two tables equal, rule for rule, each new rule restricting a sample of its own. The digest spellings, a 100-hex run, a Nostr public key and a 128-hex id in a URL's path are standard; a 128-hex key in a sentence is restricted.
- `./db/ci-parity.sh` and `scripts/check-consistency.ts` pass, and `db` typechecks.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The mnemonic regex missed a markdown list, a JSON array, quoted words, a table's row and numberings past `1.` and `2)`, and read twelve list words of prose, or a `True False` dump, as a mnemonic, refusing the episode when they crossed a line | run-it, cold-read | review pass 1 (replaced by code with a checksum) |
| 1 | The Nostr rule's word boundaries missed `_nsec1…_` and `key_nsec1…` | run-it | review pass 1 |
| 1 | No test held the brain's URL-blind reading of the 96/128 rule or a widened Nostr charset; the record overstated which digest spellings stay | cold-read, run-it | review pass 1 |
| 2 | The checksum design missed a phrase in a run of more than thirty-six list words, one typo or swap off, or in HTML and nested layouts; read lists of everyday nouns as mnemonics; and read its own word list, the tests' samples and a marker ending in a list word as mnemonics | run-it, cold-read | review pass 2 (the mnemonic left to SMD-4669) |
| 3 | The 96/128 rule kept the 64-hex rule's lookbehind, so `_<hex>_` and `key_<hex>` were missed, as the Nostr rule's were before pass 1; the Nostr rule's 59th-character guard missed a plural glued after the key; no test held the 96/128 rule's sum gap against a blank line, or its upper case | run-it, cold-read | review pass 3 |
| 3 | The record and the rule's comment said more was measured than was (runs of digits and letters; the first Nostr rule), named the 32-hex runs trace ids, and put the reviews' probes in the branch's history; the README did not say a sum line is kept in the outcome alone | cold-read, run-it | review pass 3 |
| 4 | A regression diff of main's scan against this one, over every transcript (about 1.1 million texts) and every line of the repository as the agent runner's gate reads it, found no older rule's finding changed, no new finding in a prompt or an answer, and none in the repository; main's suite passes on this code but for its rule-count row. The walkthrough found the Changelog saying a sum line stays where only the outcome's does | run-it, walkthrough | review pass 4 |

**Tidied while the files were open.** The rules' comment and the README's sentences say which digest spellings stay and which key a blank line was tested before, and the brain's docblock is rewrapped.

**Not taken.**
- **A BIP-39 mnemonic** (SMD-4669, above).
- **A decimal number of 96 or 128 digits** is read as a key, as the 64-hex rule reads one of 64.
- **Keys one to a line.** Two or more 96- or 128-hex runs alone on their lines (`cat *.sha512`, a list of signatures) are a block, and the episode is refused, as the 64-hex rule's block growth refuses its own.
- **The agent runner's gate** reads a diff's added lines with their `+`, so a sum line there never starts its line and is read as a key, as for the 64-hex rule.
- **Text glued after a URL** (`https://relay.example.com,<hex>`, `…;KEY=<hex>`) is blanked with the URL before the hex rules read, so a key there is missed, as for the 64-hex rule; a Nostr key there is found.
- **Hex of 32, 40 or 48 digits.** They are trace ids, commit shas, MD5s and device ids, by the measurement above. A 32-hex API key (some providers issue them) is no rule here.
- **Hex past 128 digits.** People paste device dumps (`ioreg`'s EDID) in what they say.
- **A hex key hard-wrapped over lines,** and a digest's other spellings (SMD-4662). The 64-hex rule shares both. A Nostr key hard-wrapped over lines is missed the same way.
- **A Google signed URL's `X-Goog-Signature=`.** It is a credential the URL rule's names leave out, beside `x-amz-signature` (SMD-4658).
- **The `url with a password` rule's quadratic time** on words joined by `.` or `-`, in the hook and the brain alike (SMD-4663).
