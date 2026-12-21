# 823. The claim engines' stop, once — consolidate.ts, extract-entities.ts and retag.ts no longer each keep a copy of their own of the first stop, the hard stop and the caller's abort, nor of the state those set (SMD-5387)

This is the third of SMD-5387's four pull requests. The first moved the number options and the CLI's door (OB1 PR 1133), and the second the run's start (OB1 PR 1141). The fourth moves the pass.

**What changed.**

- **`PassStops`**, in db/claim-run.ts, holds a run's stop and the state the stop sets, which the engine reads as its run goes:
  - the state: `stopping`, `hardStopped`, the pass's `halt`, and the stop's two signals, `onStop` and `onHardStop`;
  - `stop`, the pass's stop, which the run hands its caller. A first stop lets each worker finish the thought in hand. A stop while already stopping is the hard stop, which releases every worker's leases at once;
  - `abort`, the caller's signal taken as a first stop, in words that promise no second, and `hearCaller`, which hears that signal until the run returns.
- `hardStopped` is read-only outside `PassStops`: only the stop sets it.
- **The release stays each engine's.** The hard stop calls the engine's `releaseAll`, which stands where the engine's copy of the stop stood. Extraction's counts each thought's stop, or the scheduler's cut, before it releases the claims; consolidation's and re-tag's release them.
- **Where the engines differ, each passes the difference its copy had.**
  - `once`: whether a second hard call returns the first one's release (extraction's and re-tag's) or releases again (consolidation's).
  - `hardFirst`: whether the hard stop aborts `onHardStop` before `onStop` (consolidation's and re-tag's) or after (extraction's).

  re-tag still calls its caller's `onPass` before `onStart`; the other two call it after.
- **The engines read the state as `stops.<name>`.** Each reference to `stopping`, `hardStopped`, `halt`, `onStop` and `onHardStop` became one. The TypeScript language service found them, references only, so no string or comment changed. re-tag's reason for making `halt` anew at each pass moves to the line that does it.
- **test-engines calls `PassStops` directly, in ten rows.** They hold:
  - the first stop;
  - the hard stop, and its release with the stop's cut; with `once`, a second hard call returns the same release;
  - a second hard call without `once`;
  - the order of `hardFirst`;
  - a stop after the run returned;
  - the caller's signal through `hearCaller`: a first stop alone, which aborts `onStop` and `halt` and not `onHardStop`;
  - a writer that throws at the second signal's line: it keeps no lease and, with `once`, counts nothing again;
  - the pass's current `halt`, and a hard call after the run returned, refused even with a release kept;
  - the hard stop's state, signals and cut under each pair of `once` and `hardFirst`;
  - a writer that throws at the first stop's line: it finds the first stop's state already set.

  The rows that read the second signal's line use a lease other than the default, so the line names the run's own. (The throwing writer's row keeps the default: its writer throws at that line, so the line is never read.)

- **`scripts/copied-code.json`**, SMD-5386's record of copied code, which main brought in while this pull request was open, records the copies this one leaves: 1,926 code lines inside copies in our own code, down from 1,993. They fall in consolidate.ts (132 to 111), extract-entities.ts (117 to 96) and retag.ts (74 to 56), and re-embed's 7 lines leave it: they were a copy shared with re-tag (main's record gives the two files the same hashes), and this pull request changed re-tag's side. `bun scripts/check-copies.ts --write` wrote it, as the ratchet asks of a change that removes copies.

**Why.** At the survey's settings (70 tokens, exact), jscpd 5.4.3 finds 14 copies (214 lines) between the three engines and their modules, down from 16 (259) on main. Copies of 15 lines or more fall from 8 to 6. None is left in the stop: every one left is in the pass, which PR 4 moves. consolidate.ts is down from 2,944 lines to 2,896, extract-entities.ts from 1,955 to 1,904, and retag.ts from 1,155 to 1,125. claim-run.ts grows from 318 lines to 427.

**Held.**

- **test-live's engine sections pass** in each of the five shards that hold one, run here on a throwaway Postgres (db/with-postgres.sh) with model-call slots off. Each count is the shard's total of assertions over every section it runs, not the named sections' alone:
  - claims: extraction's [10], and the scheduler's extraction [38b], 254;
  - rest: consolidation's [16], 1,248;
  - long: re-tag's [29] and extraction's [10e], 396;
  - extract: extraction's [10f] and [10h], and the scheduler's re-tag [38t], 462;
  - sleep: extraction's [10g] and the scheduler's [38], 216.

  These sections send extraction's and consolidation's CLIs a first and a second signal, and [38b] sends the scheduler's extraction the operator's second signal and a cut. They stop a run through its caller's signal and abort a call in hand. They hold the stop's words, its exit codes and the leases the hard stop returns.

  re-tag's hard stop is held by no suite: its `once`, its `hardFirst` and its `releaseAll`. re-tag's [29] sends its CLI one signal, under --follow, and stops runs in-process with a first stop alone. Nothing sends re-tag a second signal, here as on main.

  The shards ran on this pull request's code before three changes that do not change what a run does: one method's rename (`listen` to `hearCaller`, which the checker read as a server's listen), `hardStopped` made a getter, and comments.
- **The rows have teeth.** Thirty-three mutants of `PassStops` each fail a test-engines row, and fail it as a row, without crashing the suite:
  - the first stop leaving `halt` or `onStop`, or aborting the run's first `halt` rather than the pass's current one; its line said before its state;
  - the hard stop leaving `hardStopped` or `halt`; `hardStopped`, `halt` or the cut set under one of the options alone;
  - `once` forgetting the release, or a release reused without it; `hardFirst` ignored;
  - the release losing the stop's cut, or given one it was not given;
  - the hard stop's line said before the release starts, or said again before it; the memo set after the line, at once or later; `hardStopped`, `halt`, or every abort set after the line; the line naming the default lease;
  - a stop after the run returned taken, first or hard, or returning the release kept under `once`;
  - the caller's abort said through `err`, taken even once stopping, leaving `onStop`, aborting `onHardStop`, or setting `hardStopped`; its listener left after the run returned.
- **The checks pass:** the typechecks for db, server-portable and scripts, `bun scripts/check-consistency.ts` and `bun scripts/check-unused.ts`. Each count below is a number of assertions:
  - test-engines: 954, main's 944 plus the ten direct rows;
  - test-connect: 1,094; test-cli: 614; test-coordinator: 71; test-worker-bootstrap: 189.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | the record counted twelve mutants failing a row, where one changed nothing: the release was only ever kept under `once` | run-it | the mutant reuses the release in both places, and fails a row |
| 1 | no row held the release started before the line, the memo set before it, the caller's abort of `onStop`, the pass's current `halt`, or a hard call after the run returned | mutant | four rows hold them |
| 1 | the module's header said it installs no listener, where `hearCaller` hears the caller's signal; and the old declarations' reasons were thinner in `PassStops`: what aborts `halt` and what it wakes, the windows and retries `onHardStop` aborts, and that `stopping` is set for the run's own reasons too | cold-read | the header says no process listener, and the docs carry the reasons |
| 1 | extraction's comment read as if the memo counted the stop again, and ran past the file's width; `hardStopped` was a public field anyone could set | cold-read | the comment says what the memo prevents, wrapped, and `hardStopped` is a getter |
| 2 | the throwing writer's row caught a line moved before the release, or a memo set after the line, only by crashing the suite: its third call was outside any catch; and pass 1's mutant for the first said the line twice rather than moving it | mutant | each call is caught, so the row fails by name, and the mutants move the line and the memo in place |
| 2 | the caller's abort was not held to a first stop alone: aborting `onHardStop`, or setting `hardStopped`, passed | mutant | the row holds both |
| 2 | `halt`'s doc said every engine's refusals and throws abort it, where only re-tag's do: the others end the pass for those on `passEnds` | cold-read | the doc names re-tag's |
| 2 | three comment lines ran past their files' widths, one said "this pass's copy" for the engine's, and the throwing row built a `PassStops` it did not use | cold-read | the lines are wrapped, the comment says the engine's, and the row keeps its own release list |
| 3 | the record said test-live sends each engine's CLI a second signal: it sends re-tag's none, so re-tag's hard stop is held by no suite, as on main | walkthrough | the record says so |
| 3 | the row for a hard call after the run returned kept no release, so a stop that returned the kept release after the return passed | mutant | the row keeps one first |
| 3 | `onStop`'s doc said a transient pause wakes on it, where it wakes on `halt`; `halt`'s doc read as if `passEnds` did what re-tag's abort of `halt` does; and test-engines' census comment said claim-run.ts prints nothing | cold-read | each says what the code does |
| 4 | the record paired each test-live shard's total with the sections it named, as if those sections held it, and left out [38b], which sends the scheduler's extraction its second signal | run-it | the record says the counts are the shards' totals, and names [38b] |
| 4 | no row held that a hard stop given no cut passes none, nor that a writer that throws at the second signal's line finds the hard stop's state already set: a cut added, or the state set after the line, passed | mutant | the rows hold both, and the comment says the state is set first too |
| 4 | the record said making `hardFirst` one would change what a run does, where nothing found reads the order | walkthrough | the record says the difference looks unobservable and is kept as each copy had it |
| 4 | pass 3's mutant had no script beside the others | run-it | it is in the harness with pass 4's |
| 5 | the hard stop's state was held under re-tag's options alone: `hardStopped`, `halt` or the cut set under one of `once` and `hardFirst` passed | mutant | a row holds them under each pair |
| 5 | no row held the first stop's state set before its line, and the rows' lease was the default one, so a line naming the default passed | mutant | a row throws at the first stop's line, and the rows' lease is another |
| 5 | two harness mutants no longer applied after pass 4's comment | run-it | their anchors are the code's |

**Not taken.**

- **No row holds the engines' choices of `once` and `hardFirst`.** Flipping one passes test-engines. test-live holds some of what follows from them, not all: it sends consolidation's CLI no third hard call, and re-tag's no second signal at all. A row that repeated each engine's literal would only pin it; the choices were read against each engine's copy on main.

- **The two differences stay.** consolidation's second hard call releases again and says so again, where the other two return the first release: making them one would change what a run says and does. extraction aborts its stop's signals in the other order. Nothing found reads that order (`hardStopped` is set before either abort, and what an abort of `onStop` sets is read only behind it), so the difference looks unobservable. It is kept as each copy had it, since the ticket asks for no change. Neither difference is said to be on purpose.
