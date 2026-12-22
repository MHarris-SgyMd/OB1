# 638. The agent runner's github-check names no path outside its scratch root, and a config git cannot parse is refused as final (SMD-4750)

**What changed.**

- **`github-check.ts`:** the tampered-config section's `include.path` value was the literal `/tmp/x`, and its `core.sshCommand` value `touch /tmp/pwn`. Both now name paths inside the self-check's own scratch root, where no file stands, and the next section holds that nothing stands there after.
- **Two rows for a real included file** (point 2 of the ticket's Work, decided by the maintainer on 2026-12-04):
  - an included file that sets `http.proxy` is refused as final, the include and the key it sets both named;
  - an included file git cannot parse is refused as final, in git's words.
- **`github.ts`, the runner's behaviour** (the maintainer's choice, wider than the ticket's first point): `configProblem` answers `final` where the config listing exits non-zero with git's "bad config line N in file" (`BAD_CONFIG`). Where it fails in other words, the repository's own `config` is listed by its path with includes not followed, and a key outside the allowlist there is `final` too (review pass 1). Before, every failed listing was `unsent`, a stop a caller may retry. Any other failure of the listing (no repository, a read error, a lock, no words), where the own file names nothing or cannot be listed, is still a retry. The return is before the token is minted, as it was.
- **`scripts/agent-runner/README.md`** says the rule in the push's paragraph.

**Why.** A file another process left at `/tmp/x` was read by git as an included config. The listing died, the push was answered `unsent`, and the row "include.path: refused as final" failed: on 2026-12-01 and three times on 2026-12-04, each on a branch that touches nothing of the runner's. The same case showed what the runner does with such a repository: it would have tried again at each retry, where the guard's own rule (the runner writes no such config) calls it tampering.

**Not changed.**

- `deleteBranch` answers a config problem as a failure to retry, final or not: its answer has no final form for it.
- `ensureBareRepo` (`live-run.ts`) lists the config too and answers any failure as a problem that stops the run. It has no retry to tell apart.

**Verification.**

- `bun scripts/agent-runner/github-check.ts --self-check`: 242 passed, 0 failed (248 after review pass 1), with a plain-text file at `/tmp/x` (made for the run, as none stood there, and removed after) and with none. No fixed path under `/tmp` is left in a case: the one mention is a string `BAD_CONFIG` is tested on.
- The ticket's own case, before the change: with a file at `/tmp/x` the row "include.path: refused as final, no token minted" failed, 229 passed and 1 failed, on main `a9a337c18` on 2026-12-04.
- **Mutants of `github.ts`**, each held with its backup outside the tree and killed by a named row: a bad config a retry again, or answered without `final` (the unparseable include's row); every failed listing final ("not a git repository: a retry"); the words alone, whatever the exit (the listing that exited 0); `include.path` on the allowlist (the `include.path` row, which SMD-4860 asked for); `BAD_CONFIG` as the two words alone. Two more, of wordings pass 1 took out, were killed before it.

**Review passes.**

| Pass | Found | Caught by | Fixed |
| -- | -- | -- | -- |
| 1 | (a) The rule asked git's words, and git says other things for what an include can do: a config that includes itself ("exceeded maximum include depth") and an included file git cannot open ("unable to access") were still a retry (b) `BAD_CONFIG` held two wordings written from memory, an older git's and "bad config variable", stated as fact (c) `deleteBranch` retries a config problem at every tick, tampering included | run-it, cold read | (a) on a listing that fails in other words, the repository's own `config` is listed by its path with includes off, and a key outside the allowlist there is final. Asked through the repository (`-C`), git dies the same way before it lists: found by running it. A row each against real git, six against a stub, eight mutants killed (b) the one wording read off git 2.54 is kept, the other two and their rows are gone (c) left: it is what `deleteBranch` did for a tampered config before this change, and it has no answer for "refused for good" that fits |
| 2 | (a) The row for an included file git cannot open asks for git's "unable to access", which root never gets: it opens a file of mode 000. No run is root's today (b) Pass 1's row, and its commit, counted five stub rows where there are six | cold read | (a) as root the row holds the refusal and the key, not git's words (b) the row says six; the commit stands |
