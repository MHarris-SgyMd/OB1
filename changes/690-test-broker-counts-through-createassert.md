# 690. test-broker counts through createAssert — the repo-consistency job's suite counts reach the Test-counts page (SMD-4719)

PR 2 of SMD-4719. PR 1 moved nine `db/` suites onto `createAssert`; this PR moves the tenth, test-broker, which runs in another job.

**What changed.** `createAssert`'s `report()` writes a suite's counts to the file `OB1_TEST_COUNTS` names, and CI publishes them to the wiki's Test-counts page. `deploy/federated/test-broker.ts` kept counters of its own and printed no row for an assertion that held. It runs in the repo-consistency job, which set no `OB1_TEST_COUNTS`, so no suite there could record a count.

- **`deploy/federated/test-broker.ts`** takes `createAssert()` from `db/test-support.ts`, binds `const ok: BooleanAssert = assert`, and closes with `report()`. Its own `ok()` took a detail for a failed row, and `createAssert`'s assert takes one since PR 1, so no call changed.
- **The repo-consistency job** sets `OB1_TEST_COUNTS` in its own env and, on a push to main, uploads the counts as `test-counts-repo-consistency`, as the other counting jobs do. `publish-test-counts` now needs the job. Check 50 holds all three.
- **What the job now records:** test-broker's counts, and those of `recipes/_shared/test-atomize-text.mjs` and `test-gmail.mjs`. These two already counted through `createAssert`, but with no `OB1_TEST_COUNTS` set their counts were never written.
- **`db/ci-parity.sh`'s comment** on a suite that prints no `✓` row names the three deploy suites left with counters of their own.

**Checks.** `bun scripts/check-consistency.ts` passes, check 50 included.

**Held.**

- **test-broker's total is unchanged:** 388 on main and 388 on this branch. All pass, and each prints a `✓` row.
- **A false assertion fails it:** with its first `ok(` call made false, it exits 1 with `388 assertions: 387 passed, 1 failed`.
- **The job's counts.** Six of the job's scripts name `createAssert` or `report(`. Run with `OB1_TEST_COUNTS` and `GITHUB_JOB` set as the job sets them, three write a count line: test-broker (388), test-atomize-text (67) and test-gmail (75). `check-consistency.ts`, `schedule-check.ts --self-check` and `test-counts-page.ts --self-check` write none. Given the file laid out as the publish job downloads it, `.github/ci/test-counts-page.ts` lists the three under repo-consistency.
- **Check 50 holds the wiring.** Undoing each change in turn fails the checker, which names it: the publish job's need, the upload's name and the job's env. The upload's `if:` is not held: check 50 says it does not read it.
- **Every step of the job, with the env set.** On a push the job runs 38 steps that run a command; the landing check runs on a pull request alone. Review pass 1 ran 35 of them in order, with `OB1_TEST_COUNTS` pointed at a scratch file. All exited 0, and only the same three lines were written. The three left out write none: the scripts' install and typecheck run no suite, and `reads.sh --self-check` runs no Bun (a run of it with the env set wrote nothing).

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The new upload's `if:` dropped still passes the checker, as it does for the other six counting jobs; a pull request's run would upload counts nothing downloads | mutant | none: check 50 names an upload's `if:` among what it does not read |
| 2 | The record said pass 1 ran the job's 36 steps; the job has 38 a push runs, and pass 1 ran 35 | walkthrough | the count, and the three left out named, 4ab41dfca |
| 2 | test-broker now imports `db/test-support.ts`, so a runner that copies `deploy/federated/` alone could not resolve it | cold-read | none: nothing copies it alone; the agent runner's container (SMD-4998, unmerged) mounts the whole checkout, where test-gmail already imports it |

**Tidied while the files were open.** Two readers, one on the code and one on this record: the new upload step carries the comment the other six counting jobs' do, and this record's sentences are split, its title takes the piece's shape, and two of its claims say exactly what the code does. No behaviour changed.

**Not taken.**

- **A typecheck of `deploy/federated/`.** It has no `tsconfig.json`, and no CI step typechecks it. So the `BooleanAssert` binding guards nothing there today, and nor did the old `ok(cond: boolean)`: no guard is lost. A one-off `tsc --strict` over test-broker accepts every `ok(` call. Its one error predates this change: an object literal at line 392 sets `cls` twice.
- **The optional moves** of deploy's test-tier-sh and test-canary-upgrade and dashboard's test-oauth, which the ticket leaves for afterwards, and of deploy's test-forwarding-sh, which counts the same way.
