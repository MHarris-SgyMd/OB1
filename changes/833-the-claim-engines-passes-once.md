# 833. The claim engines' passes, once — consolidate.ts, extract-entities.ts and retag.ts no longer each keep a copy of the pass's scaffolding, and jscpd finds no copy of 15 lines or more between them (SMD-5387)

This is the last of SMD-5387's four pull requests. The three before it moved:

- the number options and the CLI's door (OB1 PR 1133);
- the run's start (OB1 PR 1141);
- the run's stop (OB1 PR 1156).

**What changed.**

- **`followerStamper`**, in db/claim-run.ts, chooses a run's heartbeat row: the caller's stamper under --follow, none for a one-shot run, else the engine's own row. A failed write is said in the default words, or in the engine's own words: re-tag's also name a database that does not answer.
- **`FollowedPasses`** holds a run's passes:
  - Each pass begins with its own `halt` and, where `gateEachPass`, its own `ends` and `gate`. Then the leases a worker could not return are returned. Then the admit gate is asked; a stop while it waits returns the engine's `atGate` counts.
  - The pass runs inside the row's `during`. Its word is `outcome`: failed when a worker stopped on the provider, ok for a pass with work, and kept by an idle pass. A pass that throws ends the row failed, unless it is a database outage under --follow.
  - `followed` runs a pass that a database outage does not end. If a worker found the provider down, the row is then stamped failed with the block, and the engine waits for the provider.
  - `poll` runs a follower's passes after the first, until the run stops or reaches --limit. The first pass gets its `afterPass` and its stamp here too. Each later pass is stamped, with the engine's `beforePass` and `afterPass` around it. `pollNow` runs the next pass at once.
  - `end` says the follower's end on its row. On the engine's own row it names the provider's refusal.
- **`passWorkers`** starts the pass's workers. While the last outage's suspects are retried it starts one, and says so. A worker that throws stops the rest (through the engine's `stop`), and the pass rejects once every worker has ended.
- **`workersBanner`** is the banner's line of the run's workers. It names the model call's timeout where the engine sets one. re-tag's calls keep the configured timeout, and its line names none.
- **`rateProgress`** is consolidation's and extraction's progress line; each passes its own counts.
- **`stoppedForDatabase`**, **`failedRows`** and **`leftInPool`** are the summary's closing lines: a follower stopped while it waited for the database, the failed rows, and the rows still leased or pending.
- **`callFault`**, in db/claim-loop.ts, is the end of a thought's call loop: the caller's abort sets the thought back, and any other error is thoughtFault's.
- **Where the engines differ, each passes the difference:**
  - `gateEachPass`: re-tag makes a new `ends` and `gate` for every pass; the others do so only under the admit gate;
  - `atGate`: what a pass returns when a stop ends its wait at the admit gate;
  - `block`: extraction's last judged block, on each stamp;
  - the hooks around each poll: consolidation's reading of its stores before each pass, and extraction's judgement of its answers after each;
  - the workers' `stop`: re-tag's aborts `halt` too;
  - `holders`: consolidation's and extraction's leased line names how to find the holder; re-tag's does not.
- **The engines read the pass's `ends` and `gate` as `passes.ends` and `passes.gate`**, and `pollNow` as `passes.pollNow`.
- **`scripts/copied-code.json`**, SMD-5386's record of copied code, records the copies this pull request leaves: 1,556 code lines inside copies in our own code, down from 1,753 on main. They fall in consolidate.ts (111 to 28), extract-entities.ts (96 to 26) and retag.ts (56 to 12), and in no other file. `bun scripts/check-copies.ts --write` wrote it after main was merged, as the ratchet asks of a change that removes copies.
- **test-engines calls each of these directly, in 21 rows.** None needs a database: a `sql` that answers what each row asks stands in where a database is read.

**Why.** At the survey's settings (70 tokens, exact), jscpd 5.4.3 finds 6 copies (53 lines) between the three engines and their modules, down from 14 (214) on main. None is 15 lines or more, which is the ticket's Verify. The six left are:

- the options each engine hands claim-loop.ts's worker loop and thoughtFault (four copies: 10, 9, 9 and 8 lines);
- the pass's workers, its tail and the banner's call (10);
- the summary's failed rows beside its leftovers (7).

consolidate.ts is down from 2,896 lines to 2,788, extract-entities.ts from 1,904 to 1,802, and retag.ts from 1,125 to 1,052. claim-run.ts grows from 427 lines to 685, and claim-loop.ts from 724 to 744.

**Held.**

- **test-live passes in all six of its shards.** Each ran here on the code as it stands, on a throwaway Postgres (db/with-postgres.sh), with model-call slots off. Each count below is the shard's total of assertions over every section it runs. The engine sections each shard runs are:
  - claims, 254: extraction's [10], the scheduler's extraction [38b], and [38y], where the judge model's passes yield to extraction;
  - rest, 1,248: consolidation's [16];
  - long, 396: re-tag's [29] and extraction's [10e];
  - extract, 462: extraction's [10f] and [10h], and the scheduler's re-tag [38t];
  - sleep, 216: extraction's [10g], the scheduler's [38], and its [38c] (consolidation under a steady inflow of writes);
  - sweep, 244: the scheduler's [38p] (extraction run on through a re-embed outage).

  These sections run each engine's CLI and its run(), one-shot and under --follow. They go through the scheduler's admit gate and its stamper, and across a database outage and a provider outage. They read the banner, the progress line, the summary and the heartbeat row.
- **The rows have teeth.** Seventy-three mutants of the passes and of callFault each fail a test-engines row by name, without crashing or hanging the suite:
  - the pass's start: no new halt, end or gate; the leases returned outside the row's `during`; the gate leaving out the first stop or halt; the leases returned after the pass; no admit gate, or the admit gate asked before the leases' return; the pass outside the row's `during`;
  - the pass's word and its throw: a provider stop not read as failed, an idle pass saying ok, idle read before the pass, a database outage under --follow ending the row, a throw ending none, ending it with the block, or not waiting for its end; a one-shot run waiting out a database outage; the database wait woken by the pass's halt;
  - the wait for the provider: run with no outage or once stopping, stamped without the block, outside `during`, or woken by halt;
  - the polls: no afterPass or stamp for the first pass, a stamp before its afterPass or saying ok whatever the pass's word, pollNow ignored or never reset, no stop check after the sleep, beforePass after the pass or not awaited, a poll's pass not followed, a stamp not awaited, the first pass's included, --limit not read, a stamp without the block, the first pass's counts kept;
  - the end: a caller's row named on, the block left out, a refusal ending stopped, the end not awaited;
  - the workers: every worker while isolated, the isolated line unsaid or naming one worker's return to one, a throw stopping nothing or the rest only once every worker has ended, the pass rejecting before the others end;
  - followerStamper: the row's interval not the follower's, the caller's stamper without --follow, the engine's onError ignored, the default line's remedy gone;
  - the banner: the timeout said where none is set, --limit unsaid;
  - the progress line: not throttled, a forced line keeping the throttle's clock, --limit ignored, no time left said, the time left ignoring the failures;
  - the summary: a hard-stopped wait exiting 0, the queue unnamed; pending said at --limit, leased said once stopping or left unsaid at --limit, the holders' remedy always; failedRows' count unbounded;
  - callFault: an aborted call failed rather than set back, a set-back losing whether its thought was gone, a set-back stopping the worker after, a refused set-back going on, a call again read as a stop, a failure's stopAfter dropped.

  Two rows were added for these mutants before review:

  - A stop before a pass begins wakes its admit gate through the first stop alone, since the pass's new halt is not aborted. No row held this before.
  - The polls' row stops the run after its fifth pass, so a mutant that does not read --limit fails the row rather than polling for ever.
- **The checks pass:** the typechecks for db, server-portable and scripts, `bun scripts/check-consistency.ts` and `bun scripts/check-unused.ts`. Each count below is a number of assertions:
  - test-engines: 975, main's 954 plus the 21 direct rows;
  - test-connect: 1,094; test-cli: 614; test-coordinator: 71; test-worker-bootstrap: 189.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | seven mutants passed test-engines: a poll's stamp made before its afterPass, which would put the last pass's block on each of extraction's stamps; a poll stamping ok whatever its pass's word; pollNow never reset; the leases returned outside the row's `during`; the time left ignoring the failures; callFault's set-back losing whether its thought was gone; a throw's end given the block | mutant | the rows hold each: each poll's stamp carries its own word and the block judged after it, a row takes pollNow once, the leases' return is timed against `during`, a progress line counts failures, a set-back finds its thought gone, and a throw's end is read whole |
| 1 | the record named five shards holding an engine section, where the sweep shard's [38p] runs extraction under the scheduler too and the sleep shard's [38c] consolidation; and test-live ran before the banner's move | cold-read | all six shards ran on the code as it stands, and the record names their engine sections |
| 1 | the record gave three copies where four are the options each engine hands claim-loop.ts, called the pass's tail copy under ten lines where it is ten, and named a gate mutant the harness did not have | cold-read | the counts are four and ten, and the harness has the gate mutant |
| 1 | re-tag's pass carried two doc blocks, the first saying it returns the leases and asks the admit gate, which FollowedPasses now does; extraction left a double blank line | cold-read | one doc block says what the pass does after FollowedPasses' start, and the blank line is gone |
| 2 | twelve mutants passed test-engines: a one-shot run waiting out a database outage; the pass's word reading idle before the pass; a throw stopping the other workers only once all had ended; beforePass, the stamps and the ends not awaited; the row's interval not the follower's; the isolated line naming one worker's return to one; a forced progress line keeping the throttle's clock; leased rows unsaid at --limit; and the database check `followed` makes asking nothing | mutant | a row for each but the check (under "Not taken"): a one-shot pass meets the outage and rejects, each pass says itself whether it was idle, the other workers wait to see the stop, the stamper's writes land a moment late and the poll's stamps and hooks are read in one order, the row's value is read, and the lines are read with one worker and at --limit |
| 2 | re-tag's comment named `passEnds`, gone to `passes.ends`; a row's comment kept a mutant's label; the Changelog said re-tag held a copy of the progress line it still holds | cold-read | each says what is there |
| 3 | two mutants passed test-engines: the database wait woken by the pass's halt, which a provider outage in the pass before aborts, so a follower whose provider came back would end at a database outage as if stopped; and a poll's pass run without `followed`, so neither a database outage nor a provider outage in it would be waited out | mutant | a row aborts the pass's halt alone and finds the wait still waiting, and a row finds a provider outage in a poll's pass waited out |
| 3 | PassStops' `halt` doc said the engine makes it and named `passEnds`; FollowedPasses' doc said every pass makes its own `ends` and `gate`, where only a gated one does, and that the polls end only at a stop; claim-loop.ts's header read callFault as reading the two names before it; `own`'s, followerStamper's `onError` and the header's own list were thin or off | cold-read | each says what the code does, and the header names the banner |
| 3 | the option `gated` read as "under an admit gate", where re-tag passes true with none: it means a fresh end and gate each pass | cold-read | it is `gateEachPass` |

**Not taken.**

- **The six short copies stay.** None is 15 lines. Four are the options each engine hands claim-loop.ts's worker loop (claimWorker) and its FaultHost. They are each engine's state, read where the loop needs it (SMD-4308's design). The other two are the pass's tail and the summary's failed rows, sized under Why.
- **re-tag keeps its own progress line**, which counts what it re-tagged and has no rate. rateProgress is consolidation's and extraction's.
- **extraction keeps its own set-back** of a call its caller aborted, which counts the stop on the thought before it sets the thought back; callFault takes the rest of its call loop's end.
- **No row holds the database check `followed` makes** while it waits out an outage. The first check comes five seconds into the wait (worker-bootstrap.ts's OUTAGE_MS). FollowedPasses takes no stand-in for the sleep, so a row would add those seconds to every run of test-engines. test-live's follower sections wait out a real outage through it.
- **No row holds which signal a follower's sleep between polls wakes on.** It wakes on the first stop. A sleep that woke on the pass's halt as well would act the same: every path that aborts a pass's halt either stops the run or sets pollNow, which skips the sleep.
- **re-tag's `gateEachPass` stays true.** Its copy made each pass's end and gate whatever the admit gate. The gate is read only under an admit gate, so `gateEachPass: !!ADMIT` would act the same; the copy's choice is kept.
- **No row holds the engines' choices** of `gateEachPass`, `atGate`, `block`, the hooks and `holders`: a row that repeated each engine's literal would only pin it. The choices were read against each engine's copy on main.
