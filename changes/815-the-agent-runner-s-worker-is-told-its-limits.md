# 815. The agent runner's worker is told its limits — it can pace a long suite and stop with its reason before one ends it, and keeps a checkpoint of its branch after each commit (SMD-5313)

PR 1 of SMD-5313.

**What changed.**

- **The brief** (`brief.ts`). A section, "Your limits", follows what runs in the sandbox (`limitsSection`). It says:
  - the time in whole minutes, the turns and the budget to the cent at which the session stops, and that a session stopped by one hands back no report and no reason;
  - to pace the work, preferring the checks the touched directories need over long suites, and to stop by the way out before a limit when the work won't fit;
  - to write a checkpoint bundle to a second path in the worker's temp directory after each commit, as no reason to run on past what fits: the brief promises no read of it, which the runner doesn't make yet (review pass 1).

  The done condition's bundle keeps its meaning, the work finished, and the way out still writes none, so the runner still tells a way out by that bundle's absence. The resume's brief has the same section with its own figures: 15 minutes and the budget its first run left. The worker brief takes them as `pacing`, optional only because the brief probe (`probes.ts --brief-probe`, a real-model session on a trivial ticket) builds its brief in a probed file and gives none, so that probe reads the brief without the section until `probes.ts` next changes (review pass 2).
- **The run** (`run.ts`, `limits.ts`). The turns are a run limit (`RunLimits.maxTurns`, 200), and each session's request carries them (`SessionRequest.maxTurns`), the review's reads included. `run.ts` builds both worker briefs from the same figures it starts their sessions with, and names the checkpoint, `checkpoint.bundle`, beside the done bundle.
- **The live run** (`live-run.ts`). A session is started with the turns its request carries (`sessionLimitsFor`), not a constant of its own, so a brief can't name other turns than its session has.
- **The docs.** `docs/agent-runner.md` ("The brief") says what the brief now holds.

**Why.** A worker session stops at 30 minutes, 200 turns or its budget, and each ends the run as a work failure with nothing published. The brief named none of them, so a worker couldn't choose a short check over a long suite, or stop with its reason before a limit stopped it without one. The maintainer decided on 2026-12-17 that the brief also asks for the bundle early, and that the runner reads it from a session stopped at a limit. The second is this ticket's second pull request.

**Held.**

- `brief-check.ts`: the section word for word for 30 minutes, 200 turns and $10; its place after what runs in the sandbox and before the house rules; the done condition still naming the done bundle; no section and no checkpoint in a brief given no limits; the figures given, in whole minutes rounded down, one minute and one turn in the singular, under a minute read as one, and dollars rounded down to the cent, so a brief never names more than its session has; the worker writing both bundles where two are named; each way out naming work that won't fit within the limits; and the resume's own figures and checkpoint, its way out still writing no new done bundle.
- `run-check.ts`: in a run with a resume, each worker brief names the figures its own session request carries, the resume's budget being what the first run left, for limits set to $20, 45 and 20 minutes and 150 turns, and under the config's defaults (`runLimitsOf(DEFAULT_LIMITS)`): 30 minutes, 200 turns and $10, the resume's 15 minutes and the $8 left; each review read is started with the run's turns, the default and the set ones; and both briefs name the one checkpoint, beside the done bundle.
- `live-run-check.ts`: a session's limits take the request's turns and budget, with decision 4's model and effort; a run's turns are 200, and a config's limits leave them so.
- Twenty mutants of `brief.ts`, `run.ts`, `live-run.ts` and `limits.ts`, each run against its check, are all caught. Among them: a budget rounded to the nearest cent; the done bundle said as written "only when the work is done"; a way out without its limits reason; the section dropped from either brief; a brief naming the review's time, or the whole budget for a resume; a session, a review read or a resume started with fixed turns; the checkpoint at the done bundle's path; one minute read as none; and the way out's sentence or the done bundle's sentence dropped.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The checkpoint line told the worker its committed work "is there for the runner", which no code reads until the second pull request, and the workers' temp directory is deleted at each run's end: a worker trusting it could run on past the way out and lose the work. | cold-read | The line promises no read and says a checkpoint is no reason to run on; a row holds it. |
| 1 | The resume's way out said "writing no new bundle", which a worker could read as covering the checkpoint too. | cold-read | It says no new done bundle. |
| 3 | The checkpoint line said to write the done bundle "only when the work is done": a resumed worker leaving a finding it disagrees with could read its work as not done, write none, and have its fixes dropped as a way out (`takeResume`). | cold-read | It says to write it when the worker ends with its report; each way out names work that won't fit within the limits. |
| 2 | A budget was named rounded to the nearest cent, so a resume left $7.436 read "$7.44", more than `--max-budget-usd` gives it. | cold-read | Rounded down to the cent; a row holds it. |

**Tidied while the files were open.** Each worker session's figures are built once in `run.ts`, for its brief and its request alike, so the two can't drift; two docblocks say a worker's brief names the turns, not every session's. No behaviour changed.

**Not taken.** The runner doesn't read the checkpoint yet. A session stopped at a limit still ends the run as a work failure until the second pull request reviews and gates its checkpoint. That pull request must also remove the first run's checkpoint before the resume, and read no checkpoint of a session that finished with no done bundle (a way out), noted on the ticket. Whether `--max-turns` counts a resumed session's turns afresh or from its first run is not measured: the resume's brief names the 200 it is started with, as before this change. `probes.ts` is unchanged: it is a probed file, so the install can move to this change without a probe sweep.
