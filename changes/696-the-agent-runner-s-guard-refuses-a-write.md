# 696. The agent runner's guard refuses a write to a path outside plain ASCII — APFS folds the long s and the Kelvin sign, so a look-alike name landed on a refused one (SMD-5020)

**What changed.**
- **`guard.ts` `refusedPart`:** a root-relative path holding any character outside `\x20`–`\x7e` is a refused path, "a name outside plain ASCII". The guard's `pathProblem` checks a write's path as written and where it really is, so both spellings meet the rule. A Read is unchanged: it reaches nothing a plain name wouldn't.
- **`probes-check.ts`:** `refusedPart` refuses `AGENT<U+017F>.md`, `.mcp.j<U+017F>on`, `x/auth.t<U+017F>`, `server-portable/<U+212A>eygen.ts` and `docs/caf<U+00E9>.md`. The guard denies a Write and an Edit of `AGENT<U+017F>.md`, `.mcp.j<U+017F>on` and `server-portable/<U+212A>eygen.ts`, each a row of its own, in a real root where none exists. It also denies `<U+212A>eygen.ts` at the top of the root, which no refused name covers, by the ASCII rule alone. The test spells each name by code point, since a typed escape can arrive in a file as the raw character.
- **`docs/agent-runner.md` and `scripts/agent-runner/README.md`:** each list of refused paths names the rule.

**Why the whole path, not a fold.** Folding as APFS does means matching its case table and its normalisation. The gate already refuses every path outside plain ASCII in a commit (`gate.ts` `pathProblem`), and the repository holds none, so the guard refusing the same set costs nothing and leaves no table to drift.

**Held.**
- `bun scripts/agent-runner/probes.ts --self-check`: 386 passed.
- `gate-check.ts --self-check`: 137 passed. The gate's overall verdict on a path outside plain ASCII is unchanged: its own ASCII check (`pathProblem`) already failed it. The gate also calls `refusedPart` on every path, so such a path now fails its refused-path check as well, and the gate's report names it twice. No runner code reads which check failed.
- `bunx tsc --noEmit` in `scripts/`, and `bun scripts/check-consistency.ts`, pass.
- Mutant: with the rule's line removed, the nine new rows fail and no other: the five `refusedPart` names and the guard's four rows, which check the reason as well as the deny. `server-portable/<U+212A>eygen.ts` is still denied without the rule, since JavaScript's `toLowerCase` maps the Kelvin sign to `k` and the old comparison met `keygen.ts`, but for the keygen reason, so its rows fail on the reason. Every other name is denied only by the new rule: the long-s names, `docs/caf<U+00E9>.md` and the top-level `<U+212A>eygen.ts`.
- The probe sweep from this branch on the pinned Claude Code 2.1.329, into a scratch state directory: 43 of 43 passed.

**Review passes.** Four independent reviews, three of them followed by fixes. No finding changed the mechanism: each was the record's or a comment's wording, a test's label, or a test row's teeth. So there is no table; the findings and their `(caught: …)` tags are in the review-pass commits.

**After merge.** `guard.ts` is hashed into the probe stamp. Move the runner's install with `setup.ts checkout`, then run the probe sweep from the install before the next run.
