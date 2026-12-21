# 813. The claim engines' run start, once — consolidate.ts, extract-entities.ts and retag.ts no longer each keep a copy of their own of the code that builds the start's helpers, words its refusals, probes the provider, looks up the worker key and waits at the start (SMD-5387)

This is the second of SMD-5387's four pull requests. The first moved the number options and the CLI's door (OB1 PR 1133). The third moves the stop, and the fourth the pass.

**What changed.**

- **`passStart`**, in db/claim-run.ts, builds the start's helpers from run()'s options and writer:
  - `stoppedEarly`: a caller's signal before the pass, said in the engine's words;
  - `atStart`: a start statement that outlasts the database going away;
  - `stoppedWaiting`;
  - the banner's writer, and the check, summary and admit flags;
  - `refused`: a start refusal, said and reported to `onStart`.

  Each engine passes its own stopped line, and whether its start waits out an outage: a follower's run does, a read beside it does not. consolidate.ts passes a decision's line when the run is a decision. re-tag's start waits out no outage, as before: its lookups run once. The helpers also carry the run's signal, URL, banner flag, writer and stamper, so the probe, the key's lookup and the wait below take only what is each engine's own.
- **`chatStartRefusal`** words the start's refusal when the provider does not serve the model, or when the endpoint refuses a one-token call. Each engine passes its model and knob as the line names them: consolidate.ts its judge model, extraction its metadata model with its knob, re-tag its metadata model. Two refusals stay in their engines: extraction's of its escalation model, by GET /models, and consolidate.ts's of the decision tier.
- **`startProbe`** is a follower's first probe. It returns a stop before it, its refusal, or why the provider did not answer.
- **`startIdentity`** is the worker key's lookup, for a run that writes. It holds the no-key warning in the engine's words (none with the banner off), the refusal of a key it cannot check, and the egress gate asked again when a key did not resolve to a name. consolidate.ts asks the gate again only for a run that sends rows, not for a review.
- **`startWait`** is the wait at the start, in the follower's words, for a provider the first probe found not answering. Like waitAtStart, it takes the wait's sleep, so the suite runs it without the wall clock.
- **test-engines** calls the start's functions directly, in ten rows, none needing a database. The rows hold:
  - the helpers' stop, banner, refusal and waits;
  - the refusal's words, the endpoint's remedy whole, and a reason cut at 300 characters in both refusals;
  - the probe's four outcomes, its refusal heard by its kind, and its wake;
  - the key's lookup: no key; a key it cannot check; a one-shot run's lookup that cannot connect (warned, no name), with the egress gate then asked again and its refusal heard as the lookup's, in the gate's words; and a follower's lookup waiting the database out;
  - the wait's four outcomes, its refusal said and heard by its kind, a stop said in the engine's words, and its lines said through the caller's stamper.

**Why.** At the survey's settings (70 tokens, exact), jscpd 5.4.3 finds 16 copies (259 lines) between the three engines and their modules, down from 21 (331) on main. Copies of 15 lines or more fall from 11 to 8. None is left in the start: every one left is in the stop or the pass, which PRs 3 and 4 move. consolidate.ts is down from 3,012 lines to 2,944, extract-entities.ts from 2,025 to 1,955, and retag.ts from 1,202 to 1,155. claim-run.ts grows from 133 lines to 318.

**Held.**

- **test-live's engine sections pass** in each of the five shards that hold one, run here on a throwaway Postgres (db/with-postgres.sh) with model-call slots off. Each count is a number of assertions:
  - claims: extraction's [10], 254;
  - rest: consolidation's [16], 1,248;
  - long: re-tag's [29] and extraction's [10e], 396;
  - extract: extraction's [10f] and [10h], and the scheduler's re-tag [38t], 462;
  - sleep: extraction's [10g] and the scheduler's [38], 216.

  These sections hold the start's refusals, the start's wait for the provider, and the no-key warning ([29] and [38]). They do not hold the start's wait for the database or the egress gate asked again; test-engines' rows hold those. All five shards ran with this engine code; the claims and rest shards also ran on the first build.
- **The refusal's words are main's.** Copied into a harness, main's three inline refusal functions and `chatStartRefusal`, given each engine's arguments, agree over 111 comparisons: every probe state, with short reasons and with reasons past the 300-character cut. 72 of them are refusals. As a control, dropping a comma from the shared words makes 36 differ.
- **The rows have teeth.** Twenty-seven mutants of the start's functions each fail a test-engines row:
  - the stop ignoring the caller's signal; a run that should not wait made to wait, and a follower's made not to; the banner's writer saying when the banner is off; a refusal not reported to `onStart`; a wait the signal ended returning 2;
  - the probe skipping the stop, not woken by the caller's signal, or its refusal heard as another kind; the reason cut at 200 characters, or the missing model's not cut; a word of the endpoint's remedy changed;
  - the no-key warning ignoring the banner; the lookup's warnings dropped, or the could-not-resolve warning alone; the key's refusal heard as another kind; the egress gate not asked again, its refusal heard as egress, or its verb fixed; the lookup not under the start's wait; a one-shot run's lookup told to throw at an outage;
  - the wait going on after a stop, or stopping without the engine's line, or not woken by the caller's signal; its refusal heard as another kind, or said with no line; its stamper dropped.

  Each fails its row without crashing or hanging the suite: a start made to wait where it should not meets a signal that ends the wait, and a wait that ignores its signal meets a probe that answers after fifty calls.
- **The checks pass:** the typechecks for db, server-portable and scripts, `bun scripts/check-consistency.ts` and `bun scripts/check-unused.ts`. Each count below is a number of assertions:
  - test-engines: 944, main's 934 plus the ten direct rows;
  - test-connect: 1,094 (main's too, after merging main at b04b2c034, which added four); test-cli: 614; test-coordinator: 71; test-worker-bootstrap: 189.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | the record said test-live holds the egress gate asked again and that a row for it needs a database: no suite held it, and dropping it, or hearing its refusal as egress, passed every suite | mutant | a test-engines row reaches it with a key whose lookup cannot connect, and the record says so |
| 1 | no suite held a follower's key lookup waiting the database out, nor a one-shot run's not throwing at an outage | mutant | a row runs a follower's lookup against a closed port until a stop ends its wait |
| 1 | comments said re-tag's follower lookup runs as a one-shot run's: at an outage it rejects, where a one-shot run's warns and goes on | run-it | the comments say what it does |
| 1 | the probe's wake, the wait's stamper, the probe's and the wait's refusal kinds, and the reason's 300-character cut were held by no suite | mutant | the rows hold each |
| 1 | two of the wait's rows slept on the wall clock, 10 s of the suite | run-it | `startWait` takes the wait's sleep, and the rows pass one that returns at once |
| 1 | `chatStartRefusal`'s other remedy was never used: extraction's refusal is only ever of its metadata model, as on main | cold-read | the parameter and extraction's dead knob branch are gone |
| 2 | a stop during the wait was held for its 130, not its line: a wait that returned 130 without the engine's stop line passed every suite | mutant | the row holds the line, once, as the last thing said |
| 2 | the reason's cut was held on the endpoint's branch alone, and the endpoint's remedy by no suite: the harness held the words, not a row | mutant | the row cuts a long reason on both branches, and holds the endpoint's refusal whole |
| 2 | the wait's refusal was held for its kind, not its line | mutant | the row holds the line |
| 2 | a comment said a one-shot run's lookup warns, which no row held, and the probes the rows feed in were cast past their type | mutant | the row holds the warning, and the probes are typed |
| 3 | the record said the rest shard ran re-tag's section, which is the long shard's, and leant on rows for the no-key warning and the start's database wait that the two shards run did not hold | walkthrough | the long, extract and sleep shards ran too, and the record says which section holds what |
| 3 | the egress gate's verb was held for one word only, so a verb fixed to that word passed | mutant | the row passes another verb |
| 3 | a wait not woken by the caller's signal hung the suite rather than failing a row: the stop row's probe never answered | mutant | the probe answers after fifty calls, so the row fails |

**Not taken.**

- **Three choices the engines pass in are held by no suite.** They are consolidate.ts's review not asking the egress gate again, its decision's stop line through the run's body, and re-tag's start waiting out no outage. Each is main's, unheld here as on main, and a mutant of each passes. test-engines drives the start's functions, not each engine's run through its start, and re-tag's run meets the database before its key's lookup.

- **The key in the condition that asks the gate again.** Dropping `OB1_WORKER_KEY` from that condition passes every suite. It changes nothing: without a key, the blanket gate was already asked with no actor, so asking again gives the same answer.

- **Making re-tag's start wait out an outage.** Under `--follow`, consolidate.ts's and extraction's identity lookups wait out a database outage. re-tag's lookup runs once, as on main, so a follower's lookup rejects on an outage. Making it wait would change what it does, which this ticket does not.
