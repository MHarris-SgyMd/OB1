# 686. Nine db/ suites count through createAssert — their totals show in ci-parity and reach the Test-counts page (SMD-4719)

PR 1 of SMD-4719. `deploy/federated/test-broker.ts` and the repo-consistency job's counts are PR 2.

**What changed.** `createAssert` (`db/test-support.ts`) gives a suite one counter, the house tally and an exit code, and its `report()` is the only writer of `OB1_TEST_COUNTS`, which CI publishes to the wiki's Test-counts page. Nine database-free suites in `db/` kept their own `pass` and `fail` counters and their own `ok()`. They printed no row for an assertion that held, and a tally in a form ci-parity does not read, so `db/ci-parity.sh` showed each as `exit 0` and their counts never reached the page.

- **The nine suites** each take `const { assert, report } = createAssert();` and bind `const ok: BooleanAssert = assert;`, keeping the local name `ok`, and close with `report()` in place of their tally and exit. The cleanup before it (test-engines' listener stop, test-slot-relay's scratch directory) stays. One commit per suite.
- **`BooleanAssert`,** a type `db/test-support.ts` exports: createAssert's assert with its condition narrowed to a boolean. Each suite's own `ok()` took a boolean, so tsc refused a promise left unawaited or a function left uncalled; either is truthy and would always pass. createAssert's assert takes `unknown`, and the binding keeps the refusal. createAssert itself is unchanged there: 50 suites in eight directories use it, these nine among them.
- **`createAssert`'s assert** takes an optional `detail`, which a failed row prints after its label as JSON, as test-slot-relay's own `ok()` did; 139 of its 191 calls pass one, and none of its calls changed. A row that holds prints its label alone.
- **The in-container run of test-coordinator** (Brain Checks' `deploy-stack` job, as root in the coordinator's image) also mounts `db/test-support.ts`, which the image does not hold. The image does hold what that file imports: `config.mjs`, `version.mjs` and `connect.ts`.
- **`db/ci-parity.sh`'s comments** name deploy's suites where they named the db ones. The comment on a suite that prints no `✓` row names the four that keep counters of their own and print a failed row but never a passing one: deploy's test-tier-sh, test-forwarding-sh, test-canary-upgrade and federated/test-broker. The comment on the one-space `  ✗ label` form that `excerpt` reads credits it to deploy's suites with counters of their own. The code both comments describe still serves those four, so it stays. `scripts/suite-sections.ts`' comment on the tally form it reads, and its self-check's probe of that form, give test-tier-sh's tally where they gave test-cli's.

The nine run in the replay-gate job, which already sets `OB1_TEST_COUNTS`.

**Checks.** `.github/ci/typecheck.sh db scripts`, `bun scripts/check-consistency.ts` and `bun scripts/suite-sections.ts --self-check` pass.

**Held.**

- **Each suite's total is its old count.** Run as ci-parity's `nodb` rows run them, each suite's `N assertions` on this branch equals the passed plus failed it printed on main, and every assertion passes: test-board-findings 73, test-brain-compare 179, test-cli 580, test-connect 1,043, test-coordinator 71, test-engines 748, test-slot-relay 191, test-weekly-digest 71, test-worker-bootstrap 189; 3,145 in all. (The ticket's "about 1,550" counted the lines holding `ok(` on main: 1,189 in these nine and 374 in test-broker. The totals run higher because many of the nine's calls sit in loops.)
- **A false assertion fails each suite.** In each suite the first `ok(` call's condition was made false, the file backed up outside the repo and restored after. Each run exits 1 and its tally counts the failures: one in seven suites, 19 in test-connect and 6 in test-engines, whose first calls sit in loops.
- **test-coordinator with `--require-root`, run as a user,** still fails its root row and exits 1, now with the tally: `71 assertions: 70 passed, 1 failed`.
- **The counts reach the page's builder.** On a trial merge with main (a86924ba5) the nine ran as the replay-gate job runs them, with `OB1_TEST_COUNTS` set. Each wrote one count line (`job: replay-gate`). Given that file as the publish job lays it out, `.github/ci/test-counts-page.ts` lists all nine with their totals.
- **An unawaited check is refused.** Appending `ok(Promise.resolve(false), …)` to a suite fails `tsc` on that file (`Promise<boolean>` is not a `boolean`). With the binding's type dropped (`const ok = assert`) the same line typechecks, so the refusal is the binding's. This held in all nine suites, each file restored from a backup outside the repo.
- **The detail.** A failed row prints `  ✗  label — {"got":3}`; a held row with a detail prints its label alone; a failed row with none prints no dash.
- **The coordinator image's file set.** A scratch layout of the `db/` files `server-portable/Dockerfile` copies, with the CI step's three mounts, resolves test-coordinator's relative imports (`bun build`, packages external). Without the `test-support.ts` mount it fails on `./test-support.ts`.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The nine suites' `ok()` took `cond: unknown` where their own took a boolean, so an unawaited check would typecheck and always pass | cold-read | `BooleanAssert`, each suite's `ok` bound to it, 9138697b6 and the nine suites' commits |
| 1 | `excerpt`'s comment still named the db suites' one-space `✗` form | cold-read | reworded to deploy's own-counter suites, d21c78c5d |
| 1 | The record said 136 of test-slot-relay's calls pass a detail; an AST count gives 139 | run-it | 139, d21c78c5d |
| 2 | The record read the ticket's "about 1,550" as the nine's `ok(` lines; it counted test-broker's 374 with their 1,189 | run-it | the record says so, d21c78c5d |
| 2 | ci-parity's comment and the record read as if the four deploy suites were all that keep counters of their own; others do, and print `✓` rows | run-it | the four named as those that print a failed row and never a passing one, d21c78c5d |
| 2 | The record said about 50 suites in nine directories use createAssert; 50 in eight do | run-it | eight, d21c78c5d |
| 2 | `scripts/suite-sections.ts`' tally comment gave test-cli's old tally as its example | cold-read | test-tier-sh's, as it prints today, d21c78c5d |
| 3 | `scripts/suite-sections.ts`' self-check still probed the tally form with test-cli's old line | cold-read | test-tier-sh's, d21c78c5d |

**Tidied while the files were open.** Two readers, one on the code and one on this record: `db/ci-parity.sh`'s, `scripts/suite-sections.ts`' and the workflow's new comments read more plainly, and this record's sentences are split and its title takes the piece's shape. No behaviour changed.

**Not taken.**

- **The ticket's "drop the special case" in `db/ci-parity.sh`.** The special case is a comment. The code it describes, where a stopped suite with no `✓` row reports its failures alone, still serves the four suites that print a failed row and never a passing one. The comment now names them; the code stays until they move.
- **The optional moves** of `deploy/test-tier-sh.ts`, `deploy/test-canary-upgrade.ts` and `dashboard/test-oauth.ts` (and `deploy/test-forwarding-sh.ts`, which keeps the same pattern) are left for after PR 2, as the ticket says.
