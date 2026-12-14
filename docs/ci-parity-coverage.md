# What ci-parity spends its time on, and which rows catch nothing another does

Measured 2026-12-09 on main at f36da460, on the maintainer's Mac (18 cores), for SMD-4984. A record of what was measured on that date: rows are added and removed with every pull request, so the numbers age. A second pass, for SMD-5073 on 2026-12-11 at f82c9128, covers most of what this one did not reach. It is the [Second pass](#second-pass-2026-12-11-smd-5073) section, after "What to do". [The removal test, revised](#the-removal-test-revised-2026-12-13-smd-5228) follows it: the test a row must pass before it is removed, and an audit of SMD-5170's removals by that test.

## The question

`db/ci-parity.sh` runs before every push. Rows are added with each ticket and each review pass, and none is removed unless a later pull request runs into one, as SMD-4728 did. This spike asked three things across the whole run:

- which rows cost the most time, and which lane sets the run's length;
- which rows cannot fail, or fail only when a pull request must edit them;
- which rows fail only when another row also fails.

It removes no row. The follow-up tickets at the end do that, each with its evidence.

## Result

- **Two test-live shards set the run's length, and nothing else does.** The sweep shard took 542 s and the rest shard 540 s (medians of three runs), against runs of 552, 561 and 559 s. Every other lane ended earlier: the database-free lane's two workers 444 to 474 s each, test-schema's two widths 473 s one after the other, the pair lane 321 s (test-upgrade, beside test-preflight's first shard). Time cut from any other lane eases the load the timing rows run under (SMD-4712), but does not end a run sooner.
- **Two sections are most of those two shards.** Timed by section in a run of the two shards side by side, outside ci-parity: in the sweep shard, [38p] (re-embed's suspect isolation and back-off) took 359 s of 554; in the rest shard, [16] (consolidation through the claims) took 249 s of 604.
- **Of the suites run against them, only [38p] holds the sleep scheduler's re-embed limits.** Seven mutants of the bound, the period's cap and the back-off in `db/sleep.ts` were each failed by [38p], and six of them by no row of the unit suite, the only other suite they were run against; the seventh, a back-off that never doubles, the unit suite fails too. Its two longest scenarios, 60 and 52 s, hold six of the seven: the 60 s case S2, S3, S6 and S7, the 52 s case S1, S5 and S6. Only S4's row lies outside them. No mutant here aimed at the third longest, a 40 s inflow. Nothing to remove: a shorter [38p] means faster scenarios, which is SMD-4882's question, not this one's.
- **test-schema holds 102 pins on which migration last defines a function**: 94 `lastDefinerOf(…).startsWith(…)` terms and 8 `.endsWith(…)`, held in 64 `assert` calls, 18 of which hold pins and nothing else. They read the file tree, not the database. So they fail only when a migration redefines a function, and then whatever the new body does. A stand-in migration redefining `update_thought` with 148's own text failed 14 rows. With the literal pins on `update_thought` taken out, each of three broken bodies still failed five or six more rows. Each of those reads the installed function from the database, its text or what it does, not the migration files. The pins are SMD-4728's shape at scale: 92 commits between 2026-09-09 and 2026-11-20 edited a line holding a pin with literal arguments.
- **The outage logic three workers share is held by a unit suite of one to three seconds.** Seven mutants of `ProviderOutage` were each failed by `db/test-worker-bootstrap.ts`. No row of test-live's [10], [16] or [38p] failed a mutant the unit suite passed. What those sections can add is each worker's own wiring, which this spike did not mutate.
- **Two test-live rows repeat their neighbours.** In [10] (extraction) and [16] (consolidation), the "innocent first" ordering of the poison case failed under no mutant that the "poison first" ordering passed, across seven mutants, one aimed at the path it names. Both are open flake tickets.
- **One row is skipped everywhere, by design.** test-jev's [9] to [11] need a 606 MB model that neither CI nor ci-parity fetches. Run by hand against the pinned model they pass, with every other row of the suite.
- **test-mcp's tool-order row has teeth but a hand copy.** It is the only row a reordered `tools/list` fails. Its expected order is a list of 56 names that 17 tickets have edited.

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
- **test-mcp's order.** `tools/list` sorted by name fails one row, the order row; with that row taken out the suite passes. The row is the only one holding the order. The cost is its hand-written list, not the row.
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

## Second pass (2026-12-11, SMD-5073)

Measured on main at f82c9128. The first pass's mutants reached [38p], [16] and [10] through the outage logic the workers share, and no further. This pass took the parts it left: [38s], the rest shard beyond [16], consolidation's own wiring in [16], the pair lane's migrator and preflight checks, and the database-free lane's longest suites. It removes no row.

Since SMD-5058 ci-parity no longer runs before every push; a draft pull request's Brain Checks is the full run. So the times here are CI's, from main's Brain Checks. The Mac ran sections alone only for the mutants.

A **candidate**, as the ticket defines it, is a row where every mutant that fails it also fails some other row. A candidate is cleared when a mutant aimed at its own path fails it alone. One that no aimed mutant clears is filed for removal only where named rows hold everything it holds, for the same reason. A row that is a candidate only because a broad mutant fails it beside rows of other scenarios is reported, not filed.

Each filed removal was then made in a scratch tree, and the mutants that had failed it were run again. Each still failed a row there. That check alone is not enough. A removal can pass it and still lose what only the row held, if no mutant was aimed there. SMD-5169 passed it, and was withdrawn when a mutant aimed at its row's own check failed that row alone.

### Result

- **The sweep cell, which sets Brain Checks' length, has no removal.**
  - The sweep cell was the longest job in each of main's eight push runs ending at 48872192110: 536 to 568 s, median 554 s. The next were rest (median 478.5 s), sleep (464 s) and claims (457.5 s). Of its 539 s of suite, [38p] took 349 s and [38s] 128 s.
  - Every long [38s] candidate was failed alone by a mutant aimed at it. That includes the two switch rows, whose directions `sleep.ts` treats differently: the longer limit is said only at a start under the judge model's pool.
  - Eight [38s] candidates are left: 4.5 s together, each 1.5 s or less.
  - SMD-5169, filed for one switch row, is withdrawn.
- **[16] has one removal: SMD-5170, six rows, about 18 to 21 s.** They are its three 429 rows, the row the second of them feeds, its deadlock row and its 403 row.
  - Each mutant that fails them fails [10]'s twins, a unit suite or other [16] rows too.
  - Two mutants of `db/consolidate.ts` fail them: one of its fault host's follower flag, one of its probe. Each fails other [16] rows as well.
  - [16]'s longest rows are its own: mutants of consolidation's code fail them alone. That corrects the first pass, whose mutants were all of the shared code.
  - Of 32 [16] candidates (62.6 s), the other 26 (38.5 s) are reported below, not filed.
- **[38t] holds re-tag's scheduling, of the two sections its mutants ran against.** Its two long candidates were each failed alone by a mutant aimed at them; four rows, 3.4 s together, are left. No [38s] row fails a re-tag mutant; [29], `db/retag.ts`'s own section, met none of them.
- **The pair lane's suites do not overlap.** No migrator mutant failed `test-preflight`, though it runs `migrate.ts --reapply` and `--grant`. No preflight mutant failed both of its shards. Neither `test-upgrade` nor `test-preflight` sets Brain Checks' length.
- **The database-free lane has one removal: SMD-5163, 9 s.** `test-broker` [5]'s silent-process row, with the row before it that grants its child a slot, holds what [13]'s idle rows and the close rows hold. The Repo consistency job ran 309 to 406 s in the same eight runs, so this eases load; it does not shorten Brain Checks.
- **The pair lane and the database-free lane hold the rest of their candidates within single scenarios.** One mutant fails each scenario's steps together. They are named below, with their counts.
- **Together the two removals save about 27 to 30 s of rows, none of it in the cell that sets Brain Checks' length.** The sweep cell leads the next by 57 to 101 s. A shorter Brain Checks needs shorter scenarios in [38p] and [38s] (SMD-4882's question), then in the rest, sleep and claims cells. Fewer rows will not do it.

### Time from CI (step 1)

The times are from Brain Checks run 48872192110, main's push of f82c9128 on 2026-12-11, read two ways. Each section is timed from its header's timestamp to the next, in the job logs (read through `gh api --allow-escape-sequences`); each background leg is timed from its own stamps:

| Part | Brain Checks job | Seconds |
|---|---|---|
| [38s] | Schema against real Postgres (sweep) | 128 |
| The rest shard's sections other than [16] | Schema against real Postgres (rest) | 227 (its 434 less [16]'s 207) |
| [16] | Schema against real Postgres (rest) | 207 |
| `test-upgrade` | SQL data layer, a background leg | 160 |
| `test-preflight`, first shard | SQL data layer, a background leg | 182 |
| `test-preflight`, rest shard | The deploy gate's rest shard | 180 |
| `test-session-capture` | Repo consistency | 69 |
| `test-broker` | Repo consistency | 81 |
| run-check's self-check | Repo consistency | 15 |

The first pass's table gave the Mac's figures under ci-parity's load; run-check's 79 s there is 15 s on CI. Of the rest shard's other sections, [38t] (64 s) and [29] (59 s) are the long ones; every other is under 10 s.

The longest jobs over main's eight successful push runs ending at 48872192110 (from 48820243970, oldest first), and Repo consistency:

| Job | Seconds, each run | Median |
|---|---|---|
| Schema against real Postgres (sweep) | 552, 567, 554, 549, 557, 568, 536, 554 | 554 |
| Schema against real Postgres (rest) | 495, 455, 493, 461, 495, 490, 467, 462 | 478.5 |
| Schema against real Postgres (sleep) | 468, 461, 467, 460, 459, 469, 464, 464 | 464 |
| Schema against real Postgres (claims) | 453, 466, 458, 467, 470, 453, 457, 457 | 457.5 |
| Repo consistency | 318, 328, 406, 309, 365, 361, 400, 322 | 344.5 |

### Rows a pull request must edit (step 2)

The first pass counted these over every script. This one took only the lines added since f36da460 to the 46 suites changed since. Each added line still in the tree had its digits collapsed, as the first pass's count did. It was then looked up among the lines the same files' commits have removed since 2026-09-01, and counted by distinct ticket. As a positive control, the same script was run over 2fa070413, migration 161's commit, which bumped SMD-4728's count guard in `test-upgrade`. It finds that guard at 102 tickets.

On main it finds no line of that shape. Its hits are anchors that gather many different lines once the digits are gone: `await reapply("#")` (22 tickets) and test-preflight's `only:` filters naming migrations (25). Two more, both in test-schema, are assertions whose earlier text held last-definer pins that SMD-5022 took out: `functionsNamed("upsert_thought") === 3 …` (11) and the `upsert_thought(p_content, p_payload, p_embedding)` match (6). Their counts are the pinned lines' edits, matched on the first 90 characters; the pins' removal left those characters the same. Its search for a literal count compared for equality finds exit codes, the code's own constants, lower bounds and counts of what a row's fixture made. One row it lists is of the first pass's sentinel shape, though no count of tickets has gathered on it yet. In test-schema, `/[Mm]igration 160 \/ SMD-4493/` is matched against `order_listen_streams_end`'s comment: a migration that redefines that function must edit it.

### Rows that repeat each other (step 3)

The kit is the first pass's: scratch copies of the tree outside this one, one-section test-live shards (`x10`, `x16`, `x29`, `x38s`, `x38t`, `x2`, `x44`) added to each copy's `SHARDS`, each target on a Postgres of its own, and the tree restored after each mutant from copies kept outside it. Its files' hashes were checked equal before and after each kill map. Each target's first kill map began with two unmutated runs, except `test-thoughts`'s. Of the targets run so, every one but two passed both. `test-search-path`'s first two failed because the copy lacked `server-portable`'s packages. With those installed, its next two passed, and only runs after that are used. `test-plugins-sql` failed both, and is not used. `test-thoughts` had no unmutated run; it passed under each of the three mutants run against it.

130 mutants ran, besides the removal checks; two are void and not counted below. K7's edit did not parse. F9 changed two things at once and failed 16 rows.

**[38s], the subject sweep in the sleep scheduler (`db/sleep.ts`), against [38s].**

Round 1:

- Eighteen mutants (W1 to W18) of the sweep's turn, holds, set-downs, re-arming, bound and limits. Fifteen failed rows.
- Most failed only the one or two rows named for their path.
- W12, the key hold never read, failed eight; W8, consolidation's limit not widened, four; W7, a switch read as an end, three.

Later rounds aimed sixteen mutants (A1 to A15, and A17) at the candidates those left. Most were the mutant the row's comment names.

| Row | Mutant | Rows failed |
|---|---|---|
| "…and the rules' pool drained by the hand run, the period ends ok" (6.3 s) | A1: the switched run's failed word kept | that row alone |
| "the period after a set-down reads ok on the row" (3.0 s) | A2: a period's start keeps the sweep's word | that row alone |
| "the sweep set down mid-period leaves the polls at their pace" (4.1 s) | A3: the pass-ended signal left aborted | that row alone |
| "a lift that leaves a pooling due is read whole at the next poll" | A5: a lift read at the rescan | that row alone |
| "the rules' pool named while idle … pooled at the next poll" (1.5 s) | A6: a switch read at the rescan | that row alone |
| "another pool named between the hold's read and the check reads as the key hold" (1.0 s) | A7: the check's key refusal not read again | that row alone |
| "…and --follow reads the hold again each idle poll, on its row" (3.8 s) | A13: the idle poll's changed hold not written to the row | that row alone |
| "a pair consolidation judges after a mid-period switch to the judge model's pool gets the longer limit, said as the sweep starts under it" (6.8 s) | A15: the longer limit marked said at every start, a rules start included | that row alone |
| "a switch to the rules' pool while the sweep asks starts it again under that pool" (4.8 s) | A17: no start again after a switch to the rules' pool | that row alone |

A4 (the longer limit read after the sweep's run ended) failed nothing. The sweep's run leaves the scheduler's list in the poll it ends, so the term it drops is read only for that moment. A8 to A10 (the idle poll's read, a held sweep's one-shot exit, the hold's words) failed four rows each.

The two switch rows run one restart path in opposite directions, and A11, A12 and A14 each failed one of them only beside another row. The directions differ in one place: the longer limit is said only at a start under the judge model's pool. So whether it is said at the next start depends on the pool before it, which only the 6.8 s row tests. A15 failed that row alone. A17, aimed at the restart under the rules' pool, failed the 4.8 s row alone. SMD-5169, filed for the 6.8 s row before A15 ran, is withdrawn. Its removal check had passed: each of its five mutants still failed a row with the row gone. The eight candidates left are 1.5 s or less each, 4.5 s together, and are kept.

Three first-round mutants failed no [38s] row: W3 (the both-held end, when extraction is parked, gives the sweep no turn), W17 (the period's end reads no sweep claims) and W18 (the sweep does not wait for extraction's whole pool after a join on the backlog).

**[38t], re-tag in the sleep scheduler, against [38t] and [38s].**

- R1 to R13, of re-tag's statement hold, re-arming, key hold, start, judge wait, yield, period's end and refusals. No [38s] row failed any; ten failed [38t] rows.
- Two long candidates were then failed alone by mutants aimed at them:
  - "…one-shot, the run exits 0" (9.8 s), by R14, a lifted hold leaving re-tag's pool left;
  - "the key put back in the period" (10.6 s), by R16, a lift mid-period not written to the row. R16 is the bug the row's own fix took out (commit 97ed49534). R15, the idle poll's write instead, failed nothing.
- Four rows that only R4 fails (another key recorded not holding re-tag) are left, 3.4 s together. Each names a different part of the hold.
- R1 (the statement hold), R7 (re-tag's yield to extraction) and R9 (the period's end reading re-tag's claims) failed nothing.

**[16], consolidation through the claims.** The shared fault logic is in two places: `db/claim-loop.ts` (SMD-4308), which extraction ([10]) and re-tag ([29]) run too, and the status classification in `db/worker-bootstrap.ts`. Which suites each round ran against:

| Round | Mutants | Run against |
|---|---|---|
| 1 | C1 to C14 (`claim-loop.ts`), K1 to K9 (`db/consolidate.ts`) | `test-engines`, [10], [16], [29] |
| 2 | K7b, K11 to K18 (`db/consolidate.ts`) | `test-engines`, [16] |
| 3 | J1 to J3 (`judgePair`, `server-portable/consolidate.ts`) | `test-thoughts`, [16] |
| 4 | X1 to X6 (`worker-bootstrap.ts`), K19, K20 (`db/consolidate.ts`) | `test-worker-bootstrap`, `test-engines`, [10], [16] |
| 5 | K22, K23, K24 (`db/consolidate.ts`) | [16] |

Rounds 2, 3 and 5 were not run against [10]: [10] runs neither `db/consolidate.ts` nor `judgePair`.

- **The C mutants:** `test-engines` failed thirteen of the fourteen; C8 (an alone-blamed outage not marked the thought's doing) failed nothing. C4 (one pause more before an outage) failed 22 rows of [10], 21 of [16] and 3 of [29]; every other C mutant failed at most three rows of any suite.
- **The K mutants:** there are 22 valid ones of `db/consolidate.ts`, and 16 failed [16] rows. K14 (the wait not woken by a stop) hung its run and was stopped at 985 s. K5, K9, K12, K18 and K22 failed nothing. K22 gives the fault probe 1 ms, probably enough for the suite's local stub to answer in.
- **The J mutants:** J1 failed 23 [16] rows and J2 10; J3 nothing; `test-thoughts` failed none of them.

Rows failed alone, and the mutant that did it:

| Row | Mutant |
|---|---|
| "polls again at once after the judge answers a wait … and once" (14.6 s) | K19: a follower polls at once for ever after an answer |
| "a judge crashing … three times … fails no thought" (13.1 s) | K20: the pass after an isolated one waits the interval |
| the database cut on a failure's record (12.8 s) | K4: an unrecorded failure stays counted |
| the poison pair (10.3 s) | K8: no isolated retry |
| the suspect whose pair times out, blamed on that probe (8.5 s) | K2: processRow's probe not told to the blame |
| "a thought whose first pair is judged each cycle" (7.3 s) | K11: the wait's schedule counts a thought finished with no call |
| the refused wait probe (4.4 s), the stop mid-probe (4.0 s) | K15, K16 |
| the reasoning_effort 400, the tier's refusal | K1, K3 |

Six rows are filed: SMD-5170. They are the three 429 rows (9.9, 4.8 and 3.8 s), the follow-on row the second feeds (0.0 s), the deadlock at a pair's write (3.3 s) and the 403 probed first (2.3 s). Each has a twin in [10].

- **The shared classification:**
  - X1 (a 429 left to the probe) and X4 (backpressure making a suspect) fail the 429 rows with [10]'s twins and `test-worker-bootstrap`'s classification tables.
  - C1 (a database moment read as the thought's) fails the deadlock row with [10]'s twin and `test-engines`.
  - C3 (a probe that answered not said) fails the 403 row with [10]'s twin and `test-engines`.
- **Consolidation's own part:**
  - For the 429 rows it is the status on the judge call's error, which J1 and J2 fail with 19 and 8 other [16] rows.
  - For the 429 rows and the deadlock it is the fault host's follower flag, which K23 fails with 20 other [16] rows.
  - For the 403 it is the fault host's probe, which K24 (the probe always finding no answer) fails with four other [16] rows. K22 (the probe given 1 ms) failed nothing; the suite's local stub probably answers inside that.
  - No other `db/consolidate.ts` mutant fails any of the six.
- **The other killers:** X6 (an engine's own Error's status not read) and C4 fail them with a dozen rows or more.
- **The removal checks:** three scratch trees, each passing [16]:
  - The three 429 rows and the follow-on gone: X1, X4, X6, J1, J2 and C4 still failed 4, 2, 12, 19, 8 and 17 [16] rows.
  - With the deadlock gone too: K23 still failed 20 rows, and `tsc --noEmit` in `db/` passed.
  - With the 403 gone as well: K24 still failed 4 rows.

The 408 row is not among them: X3 (a 408 left to the probe) fails it and the unit tables, and not [10]'s 408 row.

The other 26 [16] candidates, 38.5 s, are kept. Each is a candidate because the mutant failing it fails a row of another scenario too, not a row holding what it holds. The longest are:

- the follower whose pair's timeout the probe cannot get past (7.0 s, K6, which fails the 8.5 s row too);
- the database cut while running (5.8 s, K17, with five rows of another scenario);
- the follower's row while it waits (4.5 s) and its failed stamp (3.5 s), K13's pair;
- the 408 (4.3 s);
- the 401 whose probe meets a 503 (3.3 s, J2);
- the 500-then-503 streak (2.5 s).

A set of 30 [16] rows, 59.1 s, could go together with every mutant here still failed. But it rests on that coarseness: it would take the database cut's row because a summary row of another scenario fails under K17 as well. So no ticket is filed beyond SMD-5170.

**The pair lane: the migrator.** Eight mutants of `db/migrate.ts` (G1 to G8) were run against `test-upgrade` and `test-cli`, then against `test-search-path` and both `test-preflight` shards. G1 and G3 were also run against test-live's [2] and [44]. `test-schema` applies the files bare and never runs the migrator. `test-preflight` runs it (`--reapply`, `--grant`) but failed no G mutant.

- **`test-upgrade`:** G2 (a plain run reruns applied files), G4 (`--reapply` takes a drifted file), G5 (`--reapply` records nothing new), G6 (a schema with no ledger migrated plainly), G7 (a failed migration exits 0) and G8 (a file applied without its ledger row) failed its rows.
- **Elsewhere:** G1 (a file changed after it was applied, passed over) failed four rows of [2]; G3 (the lock never refused) one row of [44]; G8 one row of `test-search-path` ("…and the real runner recorded the ledger") as well.
- **`test-cli`:** failed none.

G7 failed 51 `test-upgrade` rows. Fifty are one migration's declared prerequisite each ("a plain run fails at NNN naming MMM and --reapply"), so they are not copies of each other. The other is "a held lock on thoughts fails a plain run's 021". `test-upgrade`'s time is spread over its sections, [7] at 35 s and every other under 7 s.

**The pair lane: preflight's checks.** Eight mutants of `server-portable/preflight.ts` were run against `test-preflight`'s two shards. Each reports one database check's first failing path, or, lacking one, its first warning, as ok. The shards are [5] (the first, against a real database) and [5b] with the rest (from a fresh apply). No mutant failed rows in both shards:

- write privileges failed 18 rows of the rest shard;
- thought indexes failed rows of the rest shard;
- fingerprint backfill failed two rows of the rest shard;
- keyword search failed two rows of the first;
- the migration ledger failed two rows of the first;
- the vector extension, the audit trail and worker claims failed none.

Where one mutant failed many rows, they are one check's cases: each role's missing grant, each of the eight indexes. `test-search-path` and test-live's [9] and [29] run preflight too; these mutants were not run against them.

**The database-free lane: `test-broker`.** Eleven mutants of `deploy/federated/broker.ts` were run against it:

- F1 to F8: seven failed rows; F7 (a `done` that does not free a kept grant) failed none.
- F9: void.
- F10: a close that neither keeps nor gives back a grant where keeping is off.
- F11: the registry's own idle_s read four times over.

[5]'s "a silent socket's grant comes back after idle_s" spawns a child brain, SIGSTOPs it and waits a real 9.0 s on CI. Each of its two killers fails other rows:

- **F8 (a silent socket never ended):** [13]'s "and is ended at idle_s, its ask withdrawn".
- **F10:** [5]'s "a closed socket's grants go to the next brain at once", [8]'s close rows, and [13]'s "its grant given back for another brain", where a silent raw socket's grant goes to another brain.

F11 was aimed at the one thing only this row does: end a silent socket on the broker's clock from the registry's own idle_s. It failed no row, this one included.

So the row is filed: SMD-5163. The suite's 21 other candidates are rows within its scenarios, each about 3 s or less. For example, F2 (grants never kept) fails thirteen rows of the keeping, in [13] and [15].

**The database-free lane: `test-session-capture`.** Seven mutants of the session hook's `lib/claims.mjs` (H1 to H7) were run against it: the two stamp windows, the agent's own stamp, a lapsed record, a marker after the token moved, an ended claim's file and the renewal's floor. Each failed its own one to four rows, and no row failed under two of them. The 13 candidates are rows of one scenario failing together under one mutant: H1's three rows, for example, are one stamp's steps. None was aimed at alone.

**Not reached.** run-check's self-check (15 s on CI) was not mutated. Nor was `db/retag.ts`'s own code: [29], 59 s of the rest shard, met only the shared `claim-loop.ts` mutants.

### What to do (second pass)

| Rows | Brain Checks job | Seconds | Evidence | What to do |
|---|---|---|---|---|
| [16]'s three 429 rows, the follow-on the second feeds, its deadlock row and its 403 row | rest | about 18 to 21 (24.1 of the rows' own) | X1, X4, C1 and C3 fail [10]'s twins and a unit suite; J1 and J2 (`judgePair`'s) and K23 and K24 (`db/consolidate.ts`'s) fail other [16] rows; no other `db/consolidate.ts` mutant fails them; three scratch removals, the last of all six, kept each mutant caught | remove: **SMD-5170** |
| `test-broker` [5]'s silent-process row and its child's grant row | Repo consistency | 9.0 | F8 fails [13]'s idle row too; F10 the close rows; F11, aimed at what only it does, fails nothing; the scratch removal kept F8, F10 and F1 caught | remove: **SMD-5163** |
| [38s]'s two switch rows | sweep | 6.8 and 4.8 | A15 and A17 fail one each, alone | keep; SMD-5169 withdrawn |
| [38s]'s other eight candidates | sweep | 4.5 | each a step of a scenario a broad mutant fails whole (W5, W12, W13, W15, A9, A10) | keep |
| [16]'s other 26 candidates | rest | 38.5 | each shares its mutant with a row of another scenario | keep |
| [38t]'s four R4 rows | rest | 3.4 | R4 | keep: one hold's parts |
| [2]'s four drift rows | rest | under 1 each | G1 fails the four and nothing else | keep: one run's steps |
| `test-search-path`'s "…and the real runner recorded the ledger" | rest | under 1 | G8, which fails five `test-upgrade` rows too | keep, not aimed at: the migrator's run in an off-path session, which `test-upgrade`'s rows do not make |
| `test-upgrade`'s rows under G2, G4, G5, G6 and G8 | SQL data layer | spread | each mutant fails 2 to 9 rows of the migrator's runs, some across scenarios | keep, not aimed at one by one: a background leg of a job that does not set the run's length |
| `test-upgrade`'s prerequisite rows | SQL data layer | spread | G7 | keep: one declaration each |
| `test-preflight`'s rows under the five check mutants that failed any | SQL data layer; the deploy gate's rest shard | spread | each mutant fails one check's cases in one shard | keep: no mutant failed both shards |
| `test-session-capture`'s 13 and `test-broker`'s 21 other candidates | Repo consistency | each about 3 or less | H1 to H7, F1 to F11, each failing its rows together | keep, not aimed at one by one: a job that does not set the run's length |

The mutants no row failed are listed under each part: W3, W17, W18, A4, R1, R7, R9, R15, C8, K5, K9, K12, K18, K22, J3, F7, F11, and the vector extension, audit trail and worker claims mutants of preflight. A4 is probably equivalent, for the reason given; K22 may be too, on the suite's local stub. The others mark paths that no row run here holds. A suite this pass did not run them against may hold them, as [2] and [44] held G1 and G3. Whether to hold them is a coverage question, not this spike's. No ticket is filed for them here.

## The removal test, revised (2026-12-13, SMD-5228)

The second pass called a row a candidate when every mutant that failed it also failed some other row. A candidate that no aimed mutant failed alone was filed for removal, but only where named rows held everything it held, for the same reason. The second pass did not say how to show that they did. By that test SMD-5163 removed `test-broker` [5]'s silent-process case. Building SMD-5163 then found two checks that only that case held:

- **A setting that reaches the broker by two paths.** The case was the only one to end a silent socket on the registry's own idle_s. That setting reaches the broker through the liveness check's clock and through Bun's `idleTimeout`. The aimed mutant, F11, broke only the first path. Bun's timer still ended the socket, so the case passed and looked redundant. Breaking both paths, F11 with Bun's `idleTimeout` off, failed that case's row and no other.
- **A lower bound no mutant was aimed at.** The row asserted `took >= 4000` as well as its upper bound. A liveness clock that read idle_s as a quarter of itself (`reg.idleS * 250`) failed that row alone.

SMD-5163 moved both checks into `test-broker` [10]. This section makes "named rows hold everything it holds" a test a later pass can apply: conjunct by conjunct, and setting by setting on every path. The second-pass sections above stay as written.

### The test

The words it uses:

- A **kept row** is one that is not being removed.
- A **conjunct** is one condition of a row's assertion: the whole assertion when it tests one thing, or each term it joins with `&&`. A conjunct may be a status, a bound, a boolean, a count or a message matched. A pattern that matches text written in two places in the code is one conjunct for each place.
- A row's **subject** is the program its scenario runs: an engine of `db/` (extraction, consolidation and re-embed, which all run `db/claim-loop.ts`), the broker, a hook. The subject's **own code** is its code apart from any code it shares with other programs.
- A **setting** is a value the subject's own code reads or makes and passes on: to shared code, to the runtime (as Bun's `idleTimeout`), or to its own timers. It may be an option, a callback, an object, a flag, a timeout or a text.
- A setting's **paths** are the places where the subject's own code passes it on or uses it.

File a candidate for removal only when both rules hold:

1. **Every conjunct is held.** For each conjunct, name a kept row that asserts the same condition, and name what both reach it through: a function, or the run's own exit or state when the kept row watches the same run. The kept row may be in another section or suite. Where no kept row asserts it, run a mutant aimed at the conjunct, and see it fail both the candidate and a kept row.
2. **Every setting is broken on every path.** Break each path alone, then all of a setting's paths together. Run each mutant on a tree with the candidate and on one without it. Where a conjunct bounds a value from both sides, break that value both ways: SMD-5163's row needed a mutant that ended the socket too late (F11 with Bun's `idleTimeout` off) and one that ended it too soon (`reg.idleS * 250`). Where a mutant hangs the run, or ends it before the candidate, break the setting the other way too. Each mutant that fails the candidate must also fail a kept row on the tree without it.

Shared code is held by the rows of any program that reaches it. A setting that one program passes to shared code is that program's own, and rule 2 applies to it.

### SMD-5170's six rows, audited

SMD-5170 removed six rows from `db/test-live.ts` [16] (OB1 PR 1054). The audit read them at b82f3e536, the commit that pull request branched from. The six rows are the same at 9b446e61f, main's head when the pull request merged. `db/consolidate.ts` and `db/claim-loop.ts` changed between those two commits. So each mutant was made against b82f3e536's code, and made again on main at 9ce7238fc, after SMD-5170 merged. Each row is named here by a letter and quoted by its opening words:

- **A** (9.9 s): "two consolidate workers under a 429 for any second judge call in flight"
- **B** (4.8 s): "one pair meeting a 429 past the pauses twice in a row"
- **C** (0.0 s): "…its second outage carries the first's probe schedule on", which follows B
- **D** (3.8 s): "a consolidate suspect retried alone meeting 429s"
- **E** (2.3 s): "consolidate's judge 403 probed first, answered"
- **F** (3.3 s): "under --follow a deadlock at a pair's write"

This section's own mutants are S1 to S11, T1 to T8, T3b, U1 to U7, V1 to V6, W1 to W3, X1 to X8, X8b and X11. Its S, W and X names are not the earlier passes' mutants of those names: the first pass's S1 to S7, the second pass's W and X. The others it cites are not its own: F11 is SMD-5163's, and J1, J2, K23 and K24 are the second pass's. Each mutant name has a digit, and a row letter has none.

The six rows hold 23 conjuncts. For 22 of them a kept row asserts the same condition. Mostly that row is [10]'s twin of the removed one, and both reach the condition through the same shared code: `fault` and `followClassify` in `db/worker-bootstrap.ts`, and `thoughtFault` in `db/claim-loop.ts`. SMD-5228's record names the holder of each conjunct, and what both rows reach it through.

**One conjunct had no holder, and is restored.** Row C's pattern matched the follower's wait line from "for one token" on. In [16], where no decision tier is set, those first words are consolidation's own: the end of the `calls` text that `waitForProvider` in `db/consolidate.ts` passes to `waitOutProvider`. The rest of the line is `waitOutProvider`'s. [10]'s twin asserts extraction's text. The tide row, "a thought whose first pair is judged each cycle and its second never carries the schedule on", asserted only the line's end. T1, which drops "for one token" from the text, failed row C alone at b82f3e536 and no row on main. So the tide row now matches its second wait line from "for one token" on. The match is in an assertion the row already makes, so no time is added. On main with that change, T1 fails the tide row, and [16] passes unmutated.

**The settings.** Each mutant below breaks one setting that consolidation's own code passes on the six rows' paths. Each was run on [16] alone at b82f3e536 and on main at 9ce7238fc. The table is grouped by setting: each path alone, then the setting's paths together (the U mutants). Where breaking a setting one way hung the run, it was broken the other way too (T3b, W1 and W2, X8b). W3 breaks the fault host's `stopping` the other way from V4, which did not hang. In the last column, "the same" means as at b82f3e536; where a run hung or ended before the six, the list after the table says where. A setting with no U mutant is passed on at one place, or its mutant changes it at its source, so on every path at once (S11, T3, T3b, T4, T5).

| Mutant | What it breaks | Rows failed at b82f3e536 (which of the six) | Kept rows failed on main |
|---|---|---|---|
| | **The follow flag** | | |
| S1 | the fault host's `read`: `classifyError`'s rules, not `fault`'s | 15 (B, C, D, E) | 11 |
| T6 | `claimWorker`'s follow flag | 2 (none) | 2 |
| U1 | all three paths: S1, K23 (the fault host's `follow`) and T6 | 30 (all six) | 24 |
| | **The probe** | | |
| S4 | the fault host's probe: an answer read as a refusal | 3 (E) | 2 |
| T2 | `waitOutProvider`'s probe: never answers | 22 (A, B, C, D) | 18 |
| T3 | every path: an answer read as none | 8, the run stopped by hand before the six | 8, the same |
| T3b | every path: an answer read as a refusal | 61 (all six) | 55 |
| | **The outage object** | | |
| X2 | the fault host's: another than the workers' | 19 (B, C) | 17 |
| V2 | `claimWorker`'s: another than the workers' | 10 (D) | 10 |
| X3 | `waitOutProvider`'s: another | 20 (A, B, C, D) | 16 |
| U6 | all three paths: X2, V2 and X3 | 19 (B, C) | 17 |
| T4 | the outage never isolates its suspects (`ProviderOutage`'s flag) | 5 (none) | 5 |
| T5 | the outage's suspect window closed | 6 (none) | 6 |
| | **Isolation** | | |
| S5 | the isolated pass keeps every worker, not one | 1 (none) | 1 |
| S6 | no pass is isolated, on consolidate's own flag | 1 (none) | 1 |
| U2 | all three paths: S6, T4 and S5 | 5 (none) | 5 |
| S9 | the fault host reads every error as one a probe already found unanswered (`probedOut`) | 2 (none) | 2 |
| | **The calls in hand** | | |
| S10 | a worker's call in hand never begun (`inCall.begin`) | 3 (none) | 3 |
| T7 | `claimWorker`'s: another tracker than the workers' | 0 | 0 |
| V1 | the fault host's: another tracker | 0 | 0 |
| U3 | all three paths: S10, T7 and V1 | 3 (none) | 3 |
| | **The hard stop** | | |
| S7 | the fault host reads every pass as hard-stopped, so no database verdict | 2 (F) | 1: "…a statement timeout at a pair's write ends the follower" |
| V6 | `claimWorker` reads every pass as hard-stopped | 0 | 0 |
| U4 | both paths: S7 and V6 | 2 (F) | 1 |
| | **Stopping** | | |
| V4 | the fault host never reads the pass as stopping | 2 (none) | 2 |
| W3 | the fault host always reads the pass as stopping | 30 (A, B, C, E) | 26 |
| V5 | `claimWorker` never reads the pass as stopping | none: the run hung | none, the same |
| W1 | `claimWorker` always reads the pass as stopping | 12, the run ending before the six | 12, the same |
| U5 | both paths, never | none: the run hung | none, the same |
| W2 | both paths, always | 12, the run ending before the six | 12, the same |
| | **Error output** | | |
| X1 | the fault host's `err`: says nothing | 16 (A, B, F) | 13 |
| X11 | `claimWorker`'s `err`: says nothing | 2 (none) | 2 |
| U7 | both paths: X1 and X11 | 17 (A, B, F) | 14 |
| | **The wait** | | |
| T1 | the `calls` text: no "for one token" | 1 (C) | none; 1 with the restore: the tide row |
| S2 | the count of work that got past (`settled`): always moves | 2 (C) | 1: the tide row |
| S3 | the note: the pauses not set aside (`pausesBefore`) | 2 (C) | 1: the tide row |
| T8 | the carry window (`pollS`): never back within it | 2 (C) | 1: the tide row |
| X7 | its `writer`: says nothing | 9 (C) | 8 |
| X8 | its `wake`: never fires | none: the run hung after A to D passed | none, the same |
| X8b | its `wake`: already fired | 22 (A, B, C, D) | 18 |
| | **The rest of the fault host** | | |
| S8 | one worker, whatever `--workers` says | 4 (A) | 3 |
| S11 | every error is a request fault (`consolidateRequestFault`) | 33 (all six) | 26 |
| V3 | its `halt`: a controller nothing listens to | 2 (none) | 2 |
| X4 | its `count.providerStop`: outages not counted | 0 | 0 |
| X5 | its `count.failed`: failures not counted | 12 (none) | 12 |
| X6 | `claimWorker`'s `pollNow`: ignored | 1 (none) | 1 |

Main's count is not b82f3e536's count less the removed rows: the code changed between the two trees. Under S11, for example, the row for "a 400 whose words say 'timed out'" fails at b82f3e536 and passes on main.

Six mutants did not reach all six rows:

- **T3 hung.** It waits for a probe answer that never comes. The kill map's time limit signals `with-postgres.sh`, not the test process under it, which ran on. Its runs were stopped by hand after 12 hours, with eight rows failed and no tally.
- **V5 and U5 hung** at "a first stop while the judge call waits for a slot", a run without `--follow`: a run whose `claimWorker` never reads its stop does not end. A watchdog stopped them after 20 minutes, with no row failed.
- **X8 hung** after "a consolidate follower polls again at once after the judge answers a wait". Rows A to D had passed; E and F never ran. A watchdog stopped it.
- **W1 and W2 fail 12 rows of the first consolidation run**, after 18 rows pass, and then the suite throws and ends, before the six.

Each was broken the other way too: T3 by T3b, V5 and U5 by W1 and W2, X8 by X8b. T3b and X8b reach the six, and fail kept rows on main. W1 and W2 end the run before the six, and fail kept rows on both trees.

SMD-5170's record ran the second pass's mutants of `judgePair` and of consolidate's fault host again. This audit ran them on main too, and they fail as many rows as that record gives: J1 19, J2 8, K23 20 and K24 4.

Four mutants fail no row on either tree: T7, V1, V6 and X4. At b82f3e536 they fail none of the six, so the removal lost nothing they break. No row sees what they break. Nor do T7, V1 and V6 add a failed row when broken with the rest of their setting: U3's failed rows are exactly S10's, and U4's exactly S7's. The four are unobserved paths, not shown to be equivalent. They are left as the second pass left the mutants no row failed: a coverage question, not filed here.

Three mutants aimed at the isolated retry, S5, S6 and T4, and U2 with all three, fail none of the six. Row D never asserted that its retry ran alone; [10]'s twin asserts the "retrying … one at a time" line.

**Not broken.** These values consolidation passes on the six rows' paths were broken by no mutant here: the fault host's `sql`, `job`, `limit`, `taken`, `progress`, `onProbeRefused`, `fatal`, `count.lost` and `count.vanished`; `claimWorker`'s `sql`, `job`, `prefix`, `n`, `ttlS`, `heartbeatS`, `batch`, `limit`, `admit`, `gate`, `errAside`, `taken`, `claiming`, `limitReached`, `activeWorkers`, `unreturned`, `count`, `readRows` and `row`; `waitOutProvider`'s `who` and `stamper`; and the calls in hand as the model-call seam's slot waits read them (`callWaitsFor`). Most are the claim loop's own working parts, which every [16] case runs through. Whether a kept row holds each of them is not shown here.

The 26 other [16] candidates that the second pass kept were not tested again. A third pass would judge them by this test.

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

