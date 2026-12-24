# 619. The hex-key rules look for a hex digit before they read back — white space is read in linear time again, whatever text a rule read first (SMD-4767)

**What changed** (`recipes/session-capture-hook/lib/secrets.mjs` and `db/sensitivity.ts`, the same in both; hook 1.13.2).
- **The `64-hex token` rule and the `96- or 128-hex token` rule start with `(?=[0-9a-f])`,** before their lookbehinds. At a place with no hex digit the rule fails at once. So the lookbehinds that excuse a digest by its name (`(?<!sha-?256\s*[:=]\s*)`, `(?<!--sha-?256\s+)` and their `sha384` and `sha512` forms) read back only from a hex digit, over the white space just before it.
- **Every match is the same.** Each match of either rule starts with a hex digit (a `0x` with its `0`), so the lookahead turns down only places the rule turned down already.
- **The Chrome capture extension's** `data/sensitivity-patterns.json` is regenerated from the brain's table (check 58), extension 0.7.3. The extension runs on V8, where the slow reading was not measured: it gets the same patterns, not a measured fix.
- The comment above each rule says why, in both tables. The hook's README names the new test.

**Why.** On main, a rule whose first text was `0123456789abcdef` took over 90 s on 400 KB of spaces (the ticket), where a fresh rule took 0.2 ms.
- **What JSC does (Work item 1).** Run with `BUN_JSC_verboseRegExpCompilation=1`, a fresh 64-hex rule is compiled with a lookahead table ("Found bitmap lookahead count:(22)", "Using SIMD nibble table lookahead"). The JIT scans ahead for a place where a match can start and runs the pattern only there. When the rule's first text is `0123456789abcdef`, the log says "BM search candidates were not efficient enough. Not using BM search". Then the compiled rule tries every place. At each place in a run of spaces the lookbehinds read back over the run, so the run takes time in its square.
- **The slow reading is the JIT's code without its lookahead,** not a fall back to JSC's interpreter. The interpreter is slower still: with the JIT off (`BUN_JSC_useRegExpJIT=0`), a fresh rule took 2.7 s on 20 KB, against the spoiled JIT's 0.35 s.
- **Only the first text decides** (review pass 2). On main, `0123456789abcdef` as the rule's first text left it slow on 16 KB of spaces (225 ms). The same text read after a line of prose, or after `zzz`, left it fast (0.0 ms). A line of prose read after it did not undo it (237 ms).
- **Which first texts spoil it.** On main, 225 to 460 ms on 16 KB of spaces after each of:
  - `0123456789abcdef`;
  - one short git sha (`see commit 2759c6eee`; review pass 2), or two;
  - `ab ab ab ab ab ab ab ab`, or `abcdef01 abcdef0`.

  These left it fast (0.0 ms): 15 hex digits, `deadbeef cafe`, `a b c d e f a b c d e f a b c d`, 16 spaces, 20,000 letters, and a line of prose (review pass 1). What JSC counts was not traced further.
- **Each text width separately.** The JIT has code for one-byte (Latin-1) text and code for two-byte text, and the first text of each width decides for that width.
  - With `0123456789abcdef` first, one-byte white space was slow and two-byte fast, even after a two-byte hex text later.
  - With `0123456789abcdef` and an em space first, two-byte white space was slow and one-byte fast.
- **On Linux too.** In `oven/bun:1.4.3` on arm64, main's rule took 244 ms on 16 KB of one-byte spaces after the one-byte warm-up, and 251 ms on two-byte after the two-byte one; the branch's took 0.1 ms or less. Under amd64 emulation Bun crashed, so CI's x86-64 was not tried here.

**Held.**
- **The hook's suite:** 1,271 assertions, two new, the older ones unchanged.
  - Each width runs in a child process of its own: one-byte, and two-byte (an em space and an em dash end each text). In each, the rules' first text is `0123456789abcdef` of that width, read through the rule itself and through `redactSecrets`.
  - In each child, 64 KB of spaces, tabs or mixed white space is read by each hex rule in under 50 ms, and redacted whole, unchanged, in under 0.5 s.
  - The tests use 64 KB rather than the Verify's 400 KB, so that on a regression each width fails in seconds rather than minutes; a child stops at its first slow reading. The 400 KB figures are below.
  - **The second assertion keeps the first able to fail** (review pass 2). In each child, a copy of the 64-hex rule without its lookahead, warmed the same way, must take 20 ms or more on 16 KB of white space of that width (402 and 421 ms here). If a later Bun no longer goes slow after this warm-up, the test says so rather than passing on main.
- **`db/test-live.ts` [51]:** the same two assertions for the brain's table, in two children of its own, with `sensitivityOf` reading each text as standard in under 0.5 s. The em dash keeps the two-byte texts two-byte after `sensitivityOf`'s NFKC fold, which makes an em space a space (review pass 2).
- **Mutants:** with either rule's lookahead dropped, the hook's suite fails at the first new assertion alone. Both widths' children fail, each at its first text, after 3.9 to 8.4 s; the copy without the lookahead took 217 to 412 ms, so the second assertion held. [51]'s children, run alone (taken from `db/test-live.ts`) over main's `db/sensitivity.ts` or with either lookahead dropped, each fail in each width at the first text, after 7.4 to 9.1 s at a load average of about 50; the branch's pass. In every run the copy without the lookahead took 253 to 328 ms.
- **A fuzz of 400,000 texts.** Each text was built from:
  - hex runs near 64, 96 and 128 digits, and `0x`;
  - the digest names and their separators, and `--`;
  - a key's scope (`:read:`);
  - each kind of white space, and line breaks;
  - letters, `_` and `-`.

  Every match of both rules, in both tables, is the same as main's (about 76,000 rule-texts with a match). With `(?=[0-9])` as the lookahead instead, 1,854 of 20,000 texts differ.
- **A regression diff against main.** It compared the scan's findings, with and without the soft-wrapped view, and `sensitivityOf`. It covered every transcript on the maintainer's machine (5,145 files, about 1.12 million texts) and every repository file (1,972 texts). Every finding, every redacted text and every tier is the same as main's.
- **No other rule** of either table was slow after the same warm-ups (a hex run, the hook's probes, mixed prose): each read 64 KB of spaces or of tabs in at most 0.3 ms.
- `./db/ci-parity.sh`, `scripts/check-consistency.ts` (check 58 holds the extension's regenerated copy) and commitlint pass.

**Measured after.** Bun 1.4.3, 400 KB of white space between two letters. Each rule's `test` was timed, in each table, with `0123456789abcdef` (one-byte) or `0123456789abcdef` and an em space (two-byte) as its first text. Each cell ran in its own process, at a load average of 10 to 12. Main was stopped at 15 s.

| Shape (400 KB) | Main, after the one-byte hex | Main, after the two-byte hex | Branch, after either |
| --- | --- | --- | --- |
| Spaces, tabs, or one-byte mixed white space (spaces, tabs, line breaks, form feeds) | over 15 s | 0.1 ms | 0.1 to 0.6 ms |
| Mixed with a no-break and an em space (a two-byte text) | 0.2 to 0.4 ms | over 15 s | 0.1 to 0.6 ms |

- **The whole scan,** warmed by a text with a 16-hex run, on each shape: the hook's `redactSecrets` with the soft-wrapped view, and the brain's `sensitivityOf`. Main ran past 20 s on each one-byte shape; the branch took 3 to 9 ms.
- **With the JIT off,** the branch's rules read 400 KB in 3.6 to 4.8 ms each, both widths and both tables (load average about 50). The fix does not rest on what the JIT does.
- **The run-it reviews** timed the branch's rules one process per cell, in both tables: 42 shapes under four warm-ups (pass 1), and 26 under five (pass 2). The slowest rule cell took 5.4 ms.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The tests warmed with one-byte text only, so their two-byte text was read on main's fast code and could not fail | run-it, cold-read | review pass 1 (each width in a child process of its own) |
| 2 | The tests passed only while the warm-up spoils Bun's JIT: after a Bun that no longer goes slow, main and either mutant would pass them too | cold-read | review pass 2 (a copy without the lookahead must be slow) |
| 2 | `sensitivityOf` folds an em space and a no-break space to a space, so the brain's two-byte texts were read one-byte | cold-read | review pass 2 (an em dash in each) |

**Tidied while the files were open.** One phrase about which first texts spoil a rule, reworded in both tables' comments, both tests' comments and the Changelog; the README names the second assertion. No code changed.

**Not taken.**
- **The ticket's Work item 2 as written.** It offered to bound the lookbehinds, which would change what a digest's name excuses after many spaces. Or to move the exemptions into code, which the extension's copy would then need too. The lookahead does neither.

**Follow-ups.**
- **SMD-4781:** `redactSecrets` is quadratic in the number of keys it blanks: 500 64-hex keys on one line (80 KB) take about 1.6 s, though the scan finds them in 2 ms. On main as here (review pass 2, run-it).
