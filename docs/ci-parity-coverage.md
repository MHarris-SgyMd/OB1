# What ci-parity spends its time on, and which rows catch nothing another does

Measured 2026-12-09 on main at f36da460, on the maintainer's Mac (18 cores), for SMD-4984. A record of what was measured on that date: rows are added and removed with every pull request, so the numbers age.

## The question

`db/ci-parity.sh` runs before every push. Rows are added with each ticket and each review pass, and none is removed unless a later pull request runs into one, as SMD-4728 did. This spike asked three things across the whole run:

- which rows cost the most time, and which lane sets the run's length;
- which rows cannot fail, or fail only when a pull request must edit them;
- which rows fail only when another row also fails.

It removes no row. The follow-up tickets at the end do that, each with its evidence.

## Result

- **Two test-live shards set the run's length, and nothing else does.** The sweep shard took 542 s and the rest shard 540 s (medians of three runs), against runs of 552, 561 and 559 s. Every other lane ended earlier: the database-free lane's two workers 444 to 474 s each, test-schema's two widths 473 s one after the other, the pair lane 321 s (test-upgrade, beside test-preflight's first shard). Time cut from any other lane eases the load the timing rows run under (SMD-4712), but does not end a run sooner.
- **Two sections are most of those two shards.** Timed by section in a run of the two shards side by side, outside ci-parity: in the sweep shard, [38p] (re-embed's suspect isolation and back-off) took 359 s of 554; in the rest shard, [16] (consolidation through the claims) took 249 s of 604.
- **test-schema holds 102 pins on which migration last defines a function**: 94 `lastDefinerOf(…).startsWith(…)` terms and 8 `.endsWith(…)`, held in 64 `assert` calls, 18 of which hold pins and nothing else. They read the file tree, not the database, so they fail only when a migration redefines a function, and then they fail whatever the new body does. A stand-in migration redefining `update_thought` with 148's own text failed 14 rows. With the literal pins on `update_thought` taken out, each of three broken bodies was still failed by five or six more rows, each reading the installed function from the database (its body's text, or what it does), not the migration files. The pins are SMD-4728's shape at scale: 92 commits between 2026-09-09 and 2026-11-20 edited a line holding a pin with literal arguments.
- **The outage logic three workers share is held by a unit suite of one to three seconds.** Seven mutants of `ProviderOutage` were each failed by `db/test-worker-bootstrap.ts`. No row of test-live's [10], [16] or [38p] failed a mutant the unit suite passed. What those sections can add is each worker's own wiring, which this spike did not mutate.
- **Two test-live rows repeat their neighbours.** In [10] (extraction) and [16] (consolidation), the "innocent first" ordering of the poison case failed under no mutant that the "poison first" ordering passed, across seven mutants, one aimed at the path it names. Both are open flake tickets.
- **One row is skipped everywhere, by design.** test-jev's [9] to [11] need a 606 MB model that neither CI nor ci-parity fetches. Run by hand against the pinned model they pass, with every other row of the suite.
- **test-mcp's tool-order row has teeth but a hand copy.** It is the only row a reordered `tools/list` fails. Its expected order is a list of 56 names that 17 tickets have edited.
- **Of the suites run against them, only [38p] holds the sleep scheduler's re-embed limits.** Seven mutants of the bound, the period's cap and the back-off in `db/sleep.ts` were each failed by [38p], and six of them by no row of the unit suite, the only other suite they were run against; the seventh, a back-off that never doubles, the unit suite fails too. Its two longest scenarios, 60 and 52 s, hold six of the seven: the 60 s case S2, S3, S6 and S7, the 52 s case S1, S5 and S6. Only S4's row lies outside them. The third longest, a 40 s inflow, no mutant here aimed at. Nothing to remove: a shorter [38p] means faster scenarios, which is SMD-4882's question, not this one's.

## How it was measured

### Cost per row (step 1)

Three ci-parity runs of main at f36da460, each started when no other ci-parity run was going and the five-minute load was under 8, or when the wait for that ran out (15 minutes for runs 2 and 3; run 4's wait was two hours and did not run out):

| Run | Started at load (1, 5, 15 min) | Length | Rows failed |
|---|---|---|---|
| 1 | 6.9, 5.3, 5.5 | 552 s | none |
| 2 | 9.8, 20.2, 18.7 | 561 s | none; it began when the 15 minutes' wait ran out, the five-minute load at 20, and its times are in line with runs 1 and 4's |
| 3 | 30.2, 19.6, 19.0 | 1,074 s | eleven, most stopped at their 600 s limit; not counted: it began when the 15 minutes' wait ran out, under another session's load |
| 4 | 5.2, 7.8, 12.2 | 559 s | one: test-live [10]'s "innocent first" poison row (SMD-4586), see step 3 |

A run's length is the one its log prints; the load at its start is the wrapper script's line, kept with the logs. Runs 1, 2 and 4 are the ones used. Their medians, for the lanes that came nearest the run's length:

| Lane | Median | Runs 1, 2, 4 |
|---|---|---|
| test-live sweep shard | 542 s | 542, 553, 525 |
| test-live rest shard | 540 s | 540, 540, 554 |
| test-live claims shard | 459 s | |
| test-live sleep shard | 455 s | |
| the database-free lane | 909 s of rows over two workers | |
| test-schema, both widths one after the other | 473 s | 476, 468, 473 |
| test-upgrade, the pair lane's longer row | 321 s | 321, 309, 322 |

Rows were read from each run's own output: each row's lane and its seconds. The per-lane tables are at the end of this page. A row's seconds are its wall time beside every other lane, so they include the load the other lanes make.

Within a lane's row, sections were timed with `scripts/suite-sections.ts`, and the rows of one section by stamping each line of its output: a row's cost is the time since the row before it. Both were measured on a scratch copy of the tree, each test-live shard or section on a Postgres of its own: the sections with the sweep and rest shards side by side, the rows with one section run alone.

### Rows that cannot fail (step 2)

Three searches:

- **Constant conditions.** No `assert(true …)` or self-comparison was found in any row's script, outside a fixture a self-check writes for its own run.
- **Rows a pull request must edit.** For every script ci-parity runs, every line removed by a commit since 2026-09-01 was grouped by its text with the digits taken out, and the groups counted by distinct ticket. SMD-4728's count guard, removed on 2026-12-09, tops the count at 103 tickets, which says the method finds that shape. Of the groups whose line is still in the tree, the three largest (22 to 25 tickets: `await Bun.sleep(4000);`, `await reapply("109");`, an `only:` filter naming one migration) each gather many different lines once the digits are taken out, not one line's edits. After them come test-schema's last-definer pins and a `restored` list (9 to 20 tickets each) and test-mcp's tool order (17). The rest name a section's own migration and change when it is renumbered.
- **Skipped rows.** Runs 2, 3 and 4 set `OB1_TEST_COUNTS`, so every suite that reports through `createAssert` recorded its skips: 48 of the 130 rows do (the other 82 keep their own counters, SMD-4719, or are self-checks and typechecks). Only test-jev skipped any.

Each finding was then tested with a scratch edit, in a scratch worktree outside this one:

- **The last-definer pins.** A migration `162_smd4984_standin.sql` holding 148's text whole (its drop of the older forms and its ACL carry-over included, as a real redefinition carries them) was added, and `db/test-schema.ts` run in six ways:

  | Stand-in | The nine literal pins on `update_thought` | Failed rows |
  |---|---|---|
  | none | kept | 0 |
  | 148's text, unchanged | kept | 14 |
  | 148's text, unchanged | taken out | 5: two more pins on `update_thought`, written with a variable in a loop, which the edit did not reach; a `restored` list; a sentinel comment's migration number; a restore that names 148 |
  | no review lock | taken out | 11: the 5, and 6 on the lock |
  | no fingerprint lock | taken out | 10: the 5, and 5 on the lock |
  | no metadata derivation | taken out | 10: the 5, and 5 on the tags' lineage |

  So each broken body fails rows beyond those five, and an unchanged one fails only rows that name 148 as the last definer. For the fingerprint lock those rows read the function's installed text (its lock calls and their order), not a run of it; for the review lock, two of the six run it.
- **test-mcp's order.** `tools/list` sorted by name fails one row, the order row; with that row taken out the suite passes. The row is the only one holding the order. What costs is its hand-written list, not the row.
- **test-jev's skips.** Run with `JEV_TEST_MODEL_DIR` set to the pinned model, [9] to [11] pass.

### Rows that repeat each other (step 3)

The sample is where the run's length is: [38p] of the sweep shard and [16] of the rest shard, with [10] of the claims shard, the third worker the same code serves. To run one section alone, the scratch tree's `SHARDS` got shards of one section each (`x10`, `x16`, `x38p`). Each mutant was applied to the scratch tree, every target run side by side, each on a Postgres of its own, and the tree restored from copies kept outside it. The kit's `suite-mutant.ts` runs one suite a mutant; a runner of the same shape that runs several at once (`killmap.ts`, kept with the evidence) was used for these, and `suite-mutant.ts` for test-mcp's.

The shared outage logic, `ProviderOutage` in `db/worker-bootstrap.ts`:

| Mutant | test-worker-bootstrap (1 to 3 s) | [10] extraction | [16] consolidation | [38p] re-embed |
|---|---|---|---|---|
| P1 a suspect blamed at its fourth outage alone, not its third | 3 | 3 | 2 | 3 |
| P2 isolation never ends at a thought no suspect | 1 | 1 | 0 | 0 |
| P3 a probe that answered read as no answer | 1 | 2 | 1 | 0 |
| P4 an outage while isolating drops the kept suspects | 11 | 2 | 2 | 0 |
| P5 suspects never lapse past the window | 5 | 0 | 0 | 0 |
| P6 a settled thought stays a suspect | 3 | 2 | 0 | 1 |
| P7 a suspect blamed alone drops the other suspects | 2 | 1 | 1 | not run |

The numbers are rows failed. The unmutated baseline, run once, failed one row: [16]'s "innocent first" poison case, a known flake (SMD-4496).

Which poison-case ordering failed:

| Mutant | [10] poison first | [10] innocent first | [16] poison first | [16] innocent first |
|---|---|---|---|---|
| P1 | fails | fails | fails | fails |
| P4 | fails | passes | fails | fails (the row the unmutated baseline failed too) |
| P6 | fails | passes | passes | passes |
| P7, aimed at the innocent's retry after the poison fails | fails | passes | fails | passes |

No mutant failed an innocent-first row that its poison-first sibling passed.

Both orderings run one assertion, in a `for (const poisonFirst of [true, false])` loop. Its check of the innocent's retry after the poison fails reads `!innocentLast || …`: true, and the retry unchecked, in whichever run the innocent was not the last thought the stub was called with.

The sleep scheduler's re-embed limits, in `db/sleep.ts`, against the unit suite and [38p]:

| Mutant | test-worker-bootstrap | [38p] |
|---|---|---|
| S1 a wait never passes its bound | 0 | 4 |
| S2 the isolation never passes the period's cap | 0 | 7 |
| S3 a back-off never sets re-embed down at once | 0 | 3 |
| S4 a try backs off though a suspect was blamed alone | 0 | 1 |
| S5 the cap never trips between waits | 0 | 2 |
| S6 the back-off's window never doubles | 6 | 5 |
| S7 a drain leaves the back-off running | 0 | 1 |

Rows failed together here are mostly one scenario's consecutive assertions: the 60 s case that passes the cap across waits asserts five things in turn, and its later rows cost nothing of their own.

[38p]'s rows by their own time (each row's seconds since the row before it, the section run alone):

| Seconds | Row (shortened) |
|---|---|
| 60.1 | waits each under the bound that together pass the period's cap (and four rows after it, 0 s each) |
| 52.1 | a pause before a try's limit: the back-off runs its whole window on the scheduler's clock |
| 40.3 | a steady inflow, neither pool drained: the turns alternate |
| 22.0 | re-embed set down at a turn's start, its endpoint not answering, under an inflow |
| 20.5 | an isolation longer than the share |
| 20.4 | the isolation's count ends at the first drain not isolated |
| 17.8 | a live write's pause mid-isolation counts toward neither the cap nor the bound |
| 16.4 | a provider back 4 s after each crash, at a tenth of the shipped numbers |
| 15.9 | the outage a thought failed alone leaves, passing the cap, begins no back-off |
| 15.5 | a crash that hangs the provider |
| 69.7 | the fourteen other rows, together (the 60 s case's four later rows among them); the run's start before its first row, Postgres's start among it, took 11.2 s more |

The share rows (SMD-4384: the inflow, the share spent, a period ending with work left) were not aimed at by any mutant here; no finding is made about them.

**What step 3 did not reach, in its timebox.** [16]'s wiring of the outage logic in `db/consolidate.ts`, beyond what the shared mutants reach; [38s], the sweep shard's other long section (139 s); the rest of the rest shard; and two of the places the ticket named for its sample, the pair lane (test-upgrade, test-preflight) and the database-free lane's longest rows (test-session-capture, test-broker, run-check's self-check), none of which sets the run's length.

### Ways ci-parity differs from CI (step 4)

Check 35 of `scripts/check-consistency.ts` already holds ci-parity's script and typecheck lines to the workflow's, both ways: a step CI runs that ci-parity lacks fails it, and so does a line of ci-parity no step runs. So no row runs in one and not the other except:

- **What check 35 excuses** (`PARITY_NOT_RUN`): four jobs that need Docker (`deploy-stack`, `deploy-stack-brains`, `deploy-stack-auth`, `auth-poc`), `publish-test-counts`, and `scripts/check-landing.ts`, which reads a pull request's commit range.
- **What check 35 does not read**, because it reads Bun scripts and typechecks only: `.github/ci/changes.sh --self-check` and `.github/ci/reads.sh --self-check` (repo-consistency), `jev/h2o/test_serve.py` (portable-server), commitlint, actionlint and workflow-lint's `shellcheck .github/ci/*.sh`, and the `deploy-stack-observability` job's `smoke.sh`.
- **What ci-parity adds**, none of it a row: its own checks that each lane ran the rows it was given (`free_count`, `ran_row`).

Nothing ci-parity runs is missing from CI. Of what CI runs that ci-parity does not, the two `--self-check`s, the shellcheck step and the Python test are cheap and need no Docker; they are a candidate for ci-parity, not for removal, and out of this spike's scope.

## What to do

| Rows | Lane | Seconds | Evidence | What to do |
|---|---|---|---|---|
| test-schema's 102 last-definer pins and 5 `restored` lists | schema | under 1 | the stand-in migration (step 2) | remove the pins, keeping each assertion's other terms: **SMD-5022** |
| test-live [10]'s and [16]'s "innocent first" poison rows | claims, rest | 10.4 and 10.7 (on Linux, in three CI runs: 10.3, and 10.3 to 11.8) | P1, P4, P6, P7 (step 3) | remove, or rewrite to hold the retry it names: **SMD-5024** |
| test-mcp's tool-order row | database-free | 0 of its 44 | the sorted `tools/list` mutant | keep: the only row holding the order. Its 56-name list could be derived from the registration order, which would end its edits; not filed, as it removes nothing |
| test-jev [9] to [11] | database-free | 0 (skipped) | passed by hand against the model | keep: a 606 MB model neither CI nor ci-parity fetches |
| test-live [38p] | sweep | 359 | S1 to S7 (step 3) | keep: of the two suites run against them, the only one failing six of the seven |
| test-worker-bootstrap's outage rows | database-free | 1 to 3 | P1 to P7 | keep: they fail every mutant of the shared outage logic, the live rows fewer |

Neither follow-up shortens a run by much. The two shards that set its length lose 10.7 s (rest, by SMD-5024) and nothing (sweep). The sweep shard's length is [38p]'s scenarios, which, of the suites run against them, alone hold the scheduler's limits; the rest shard's largest part is [16], whose consolidation-specific wiring this spike did not mutate. What the run spends beyond those two shards is load on every other lane's timing rows (SMD-4712), and the flakes that load brings: both rows SMD-5024 removes are open flake tickets, and one failed in this spike's own quiet run.

## The rows by lane

From runs 1, 2 and 4. A lane's rows run one after another, except the database-free lane's, which two workers share, and the pair lane's two, which run side by side. Each suite's assertion count is on the wiki's [Test-counts page](https://github.com/MHarris-SgyMd/OB1/wiki/Test-counts), which Brain Checks updates on every push to main. `free` is the database-free lane, `pair` test-upgrade beside test-preflight's first shard, `database` the lane on the shared Postgres.

### free: 100 rows, 909 s of rows (median)

| Row | Median s | Runs (s) |
|---|---:|---|
| `recipes/session-capture-hook/test-session-capture.mjs` | 131 | 131, 123, 153 |
| `deploy/federated/test-broker.ts` | 81 | 81, 81, 80 |
| `scripts/agent-runner/run-check.ts --self-check` | 79 | 96, 79, 78 |
| `db/test-slot-relay.ts` | 73 | 72, 73, 73 |
| `deploy/test-canary-upgrade.ts` | 62 | 58, 62, 84 |
| `server-portable/test-server.ts` | 59 | 59, 59, 60 |
| `scripts/podman-forwarding.ts --self-check` | 49 | 43, 49, 49 |
| `mcp-server/test-mcp.ts` | 44 | 44, 45, 42 |
| `db/test-connect.ts` | 34 | 35, 34, 33 |
| `db/test-engines.ts` | 30 | 33, 30, 28 |
| `scripts/agent-runner/gate-check.ts --self-check` | 25 | 26, 19, 25 |
| `db` | 21 | 15, 21, 22 |
| `server-portable/test-thoughts.ts` | 21 | 21, 21, 21 |
| `server-portable/test-rest.ts` | 16 | 16, 16, 16 |
| `server-portable` | 15 | 13, 15, 19 |
| `scripts/check-consistency.ts` | 15 | 15, 14, 15 |
| `scripts/agent-runner/setup.ts --self-check` | 13 | 13, 13, 10 |
| `deploy/orchestration/runner.ts --self-check` | 13 | 12, 13, 13 |
| `evals` | 12 | 16, 12, 12 |
| `mcp-server` | 11 | 16, 11, 9 |
| `dashboard` | 11 | 12, 9, 11 |
| `rest-client` | 11 | 13, 11, 8 |
| `db/test-coordinator.ts` | 9 | 8, 9, 9 |
| `scripts/agent-runner/probes.ts --self-check` | 8 | 8, 8, 8 |
| `deploy/auth/provision.ts --self-check` | 8 | 9, 8, 7 |
| `server-portable/test-plugins.ts` | 6 | 5, 6, 6 |
| `db/test-cli.ts` | 6 | 7, 4, 6 |
| `deploy/test-tier-sh.ts` | 5 | 5, 5, 6 |
| `scripts/agent-runner/github-check.ts --self-check` | 4 | 5, 4, 4 |
| `scripts` | 4 | 5, 4, 4 |
| `scripts/agent-runner/live-run.ts --self-check` | 3 | 3, 3, 2 |
| `recipes/_shared/test-gmail.mjs` | 3 | 3, 3, 3 |
| `jev/test-jev.ts` | 2 | 2, 2, 2 |
| `db/test-brain-compare.ts` | 2 | 2, 2, 1 |
| `deploy/instance.ts --self-check` | 2 | 2, 2, 3 |
| `deploy/auth/target.ts --self-check` | 2 | 2, 2, 2 |
| `db/test-replay.ts` | 2 | 3, 2, 2 |
| `deploy/test-forwarding-sh.ts` | 2 | 3, 2, 2 |
| `deploy/forwarder.ts --self-check` | 1 | 1, 1, 1 |
| `rest-client/test-client.ts` | 1 | 1, 1, 1 |
| `integrations/test-auth.ts` | 1 | 1, 1, 1 |
| `db/bench-brains.ts --self-check` | 1 | 1, 1, 1 |
| `db/test-worker-bootstrap.ts` | 1 | 1, 2, 1 |
| `deploy/auth` | 1 | 2, 1, 1 |
| `scripts/agent-runner/brief-check.ts --self-check` | 1 | 0, 1, 1 |
| `scripts/agent-runner/gates-check.ts --self-check` | 1 | 1, 1, 1 |
| `scripts/agent-runner/schedule-check.ts --self-check` | 1 | 0, 1, 1 |
| `evals/eval-jev-gate.ts --self-check` | 1 | 1, 1, 0 |
| `deploy/auth/admin.ts --self-check` | 1 | 0, 1, 1 |
| `scripts/agent-runner/bundle-check.ts --self-check` | 1 | 1, 1, 0 |
| `jev` | 1 | 2, 1, 1 |
| `scripts/agent-runner/reconcile-check.ts --self-check` | 1 | 1, 1, 1 |
| `scripts/agent-runner/tick-check.ts --self-check` | 1 | 0, 1, 1 |
| `scripts/agent-runner/publish-check.ts --self-check` | 0 | 1, 0, 0 |
| `server-portable/test-auth.ts` | 0 | 0, 0, 0 |
| `server-portable/test-jobs.ts` | 0 | 0, 0, 0 |
| `evals/eval-thought-kinds.ts --self-check` | 0 | 0, 1, 0 |
| `evals/eval-calibration.ts --self-check` | 0 | 0, 0, 0 |
| `evals/eval-write-path.ts --self-check` | 0 | 0, 0, 0 |
| `evals/eval-judge.ts --self-check` | 0 | 0, 0, 0 |
| `evals/eval-judge-decide.ts --self-check` | 0 | 0, 0, 0 |
| `evals/eval-judge-propose.ts --self-check` | 0 | 0, 0, 0 |
| `evals/eval-mediated-pairs.ts --self-check` | 0 | 0, 0, 0 |
| `evals/eval-projection-replay.ts --self-check` | 0 | 0, 0, 0 |
| `evals/eval-transitive-freshness.ts --self-check` | 0 | 0, 0, 0 |
| `evals/eval-stated-status.ts --self-check` | 0 | 0, 0, 1 |
| `evals/eval-priority.ts --self-check` | 0 | 0, 0, 0 |
| `evals/eval-priority-gates.ts --self-check` | 0 | 0, 0, 0 |
| `evals/eval-inferred-priority.ts --self-check` | 0 | 0, 0, 0 |
| `evals/eval-claim-validity.ts --self-check` | 0 | 1, 0, 0 |
| `evals/eval-plan-context.ts --self-check` | 0 | 0, 0, 0 |
| `deploy/orchestration/provision.ts --self-check` | 0 | 0, 1, 0 |
| `db/ingest-markdown.ts --self-check` | 0 | 0, 0, 0 |
| `db/ingest-records.ts --self-check` | 0 | 0, 0, 0 |
| `db/claim-report.ts --self-check` | 0 | 0, 0, 0 |
| `db/test-weekly-digest.ts` | 0 | 0, 0, 0 |
| `dashboard/test-oauth.ts` | 0 | 0, 0, 0 |
| `deploy/edge/edge.ts --self-check` | 0 | 0, 0, 0 |
| `deploy/federated/broker.ts --self-check` | 0 | 0, 0, 0 |
| `deploy/federated/federated.ts --self-check` | 0 | 0, 0, 0 |
| `scripts/ci-step-times.ts --self-check` | 0 | 0, 0, 0 |
| `scripts/suite-sections.ts --self-check` | 0 | 0, 0, 0 |
| `scripts/agent-runner/dry-run.ts --self-check` | 0 | 0, 0, 0 |
| `scripts/agent-runner/claims-check.ts --self-check` | 0 | 0, 0, 0 |
| `scripts/agent-runner/board-check.ts --self-check` | 0 | 0, 0, 0 |
| `scripts/agent-runner/live-check.ts --self-check` | 0 | 1, 0, 0 |
| `scripts/agent-runner/precheck-check.ts --self-check` | 0 | 0, 0, 0 |
| `.github/ci/test-counts-page.ts --self-check` | 0 | 0, 0, 0 |
| `evals/board-replay.ts --self-check` | 0 | 0, 0, 0 |
| `evals/eval-little.ts --self-check` | 0 | 0, 0, 0 |
| `evals/eval-orchestration.ts --self-check` | 0 | 0, 0, 0 |
| `evals/eval-auth.ts --self-check` | 0 | 0, 0, 0 |
| `deploy/auth/store.ts --self-check` | 0 | 0, 0, 0 |
| `deploy/auth/limits.ts --self-check` | 0 | 0, 0, 0 |
| `db/sync-linear.ts --self-check` | 0 | 0, 0, 1 |
| `db/ingest-linear.ts --self-check` | 0 | 0, 0, 0 |
| `db/ingest-items.ts --self-check` | 0 | 0, 0, 0 |
| `db/bench-live.ts --self-check` | 0 | 0, 0, 0 |
| `db/test-board-findings.ts` | 0 | 0, 0, 0 |
| `recipes/_shared/test-atomize-text.mjs` | 0 | 0, 0, 0 |

### live-sweep: 1 row, 542 s of rows (median)

| Row | Median s | Runs (s) |
|---|---:|---|
| `OB1_LIVE_SHARD=sweep db/test-live.ts` | 542 | 542, 553, 525 |

### live-rest: 1 row, 540 s of rows (median)

| Row | Median s | Runs (s) |
|---|---:|---|
| `OB1_LIVE_SHARD=rest db/test-live.ts` | 540 | 540, 540, 554 |

### pair: 2 rows side by side, the lane as long as the longer, 321 s (median)

| Row | Median s | Runs (s) |
|---|---:|---|
| `db/test-upgrade.ts` | 321 | 321, 309, 322 |
| `OB1_PREFLIGHT_SHARD=first server-portable/test-preflight.ts` | 191 | 184, 191, 228 |

### schema: 2 rows one after the other, 473 s a run (the median of each run's sum)

| Row | Median s | Runs (s) |
|---|---:|---|
| `db/test-schema.ts` | 236 | 211, 236, 254 |
| `OB1_EMBEDDING_DIM=768 OB1_EMBEDDING_MODEL=nomic-embed-text db/test-schema.ts` | 232 | 265, 232, 219 |

### live-claims: 1 row, 459 s of rows (median)

| Row | Median s | Runs (s) | Failed |
|---|---:|---|---:|
| `OB1_LIVE_SHARD=claims db/test-live.ts` | 459 | 459, 461, 457 | 1 |

### live-sleep: 1 row, 455 s of rows (median)

| Row | Median s | Runs (s) |
|---|---:|---|
| `OB1_LIVE_SHARD=sleep db/test-live.ts` | 455 | 446, 455, 456 |

### live-long: 1 row, 384 s of rows (median)

| Row | Median s | Runs (s) |
|---|---:|---|
| `OB1_LIVE_SHARD=long db/test-live.ts` | 384 | 376, 384, 389 |

### live-extract: 1 row, 375 s of rows (median)

| Row | Median s | Runs (s) |
|---|---:|---|
| `OB1_LIVE_SHARD=extract db/test-live.ts` | 375 | 365, 375, 377 |

### database: 19 rows, 323 s of rows (median)

| Row | Median s | Runs (s) |
|---|---:|---|
| `server-portable/test-local-provider.ts` | 87 | 90, 87, 87 |
| `server-portable/test-e2e-sql.ts` | 46 | 41, 46, 49 |
| `server-portable/test-plugin-ports.ts` | 43 | 34, 43, 55 |
| `server-portable/test-plugins-sql.ts` | 30 | 32, 29, 30 |
| `server-portable/test-rest-sql.ts` | 25 | 25, 25, 28 |
| `server-portable/test-egress.ts` | 25 | 26, 23, 25 |
| `server-portable/test-store-sql.ts` | 14 | 11, 14, 16 |
| `db/test-search-path.ts` | 13 | 11, 18, 13 |
| `server-portable/test-chunking.ts` | 10 | 10, 11, 10 |
| `evals/eval-write-path.ts --gate` | 8 | 9, 7, 8 |
| `OB1_FIXTURE_RESET=1 evals/eval-priority.ts --seeded` | 3 | 5, 3, 3 |
| `OB1_FIXTURE_RESET=1 evals/eval-priority-gates.ts --seeded` | 3 | 3, 2, 3 |
| `server-portable/test-audit.ts` | 3 | 3, 2, 3 |
| `server-portable/test-update-delete.ts` | 3 | 3, 3, 4 |
| `server-portable/test-agents.ts` | 3 | 3, 3, 4 |
| `OB1_FIXTURE_RESET=1 evals/eval-projection-replay.ts --fixture-check` | 2 | 2, 3, 2 |
| `server-portable/test-chunk-context.ts` | 2 | 2, 2, 2 |
| `server-portable/test-embedding-dimensions.ts` | 2 | 2, 2, 1 |
| `integrations/test-writes.ts` | 1 | 1, 0, 1 |

### preflight-rest: 1 row, 206 s of rows (median)

| Row | Median s | Runs (s) |
|---|---:|---|
| `OB1_PREFLIGHT_SHARD=rest server-portable/test-preflight.ts` | 206 | 203, 206, 227 |

