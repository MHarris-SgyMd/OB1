# 757. test-live [26]'s model stub answers each call by the mode set when it arrived — a late "slow" call no longer takes the next run's one-shot answer (SMD-5269)

**What changed.** In `db/test-live.ts` [26], the stub model server that `db/lint-sweep.ts`'s Tier 3 cases call reads its `mode` once, as each call arrives (`const asked = mode`), and chooses its answer from that reading alone. A one-shot mode ("half", "flaky") is set back to "answer" in the same step it is read, so only the first call to arrive in it takes it, even with two calls arriving together.

**Why.** A "slow" call slept 2.5 s and then read `mode` again to choose its answer. Its run gives up after 1 s (`OB1_LLM_TIMEOUT=1`) and exits, and the test then sets the one-shot "half": the next run's first call is to get prose, its second a readable answer, and the row wants one answer of two unreadable. If that first call came more than about 1.5 s after the slow run gave up, the slow call woke first, took the prose and set `mode` back, and the half run read two good answers. It had not been seen to fail; it was found by reading, during SMD-4509.

**Held.** Each run is [26] alone, from an untracked copy of the suite with the sleep shard cut to [26] (removed after), on a Postgres of its own with background slots off:
- **Before the change,** [26] passed, 33 of 33. With a 2 s wait after the test sets "half", so that the half run's first call comes late, the unreadable-answers row failed, 32 of 33: the half run read "30 sent in 2 call(s): 4 finding(s)", both answers readable.
- **After it,** [26] passed, 33 of 33, with no wait and with the 2 s wait; the half run read "2 finding(s), 1 answer(s) unreadable".
- **A mutant** whose slow call reads `mode` again after its sleep, and spends a one-shot as the old stub did, failed the row with the 2 s wait, 32 of 33, the half run reading 4 findings.
- **Two calls at once in "half"**, the first held 300 ms in the stub's `onCall` so that the second arrives meanwhile, added to [26] after the half run: the old stub and this change each gave the prose to one of the two; the change as first written, which set `mode` back only when it answered, gave it to both. [26] passed, 33 of 33, in all three.
- **Typecheck:** `tsc --noEmit` in `db/` passes; `scripts/check-consistency.ts` passes.

No row in CI holds it: plain [26] passed before the change too, and the race shows only with the half run's first call late, as in the runs above.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 2 | The change as first written read the mode before the stub's two awaits (the request's body, `onCall`) but set a one-shot mode back to "answer" only when it answered, after them. The old stub had read and reset in one step, so two calls arriving together in "half" or "flaky" now both took the one-shot answer (run for "half"). Nothing in [26] sends calls together | cold-read | the one-shot is spent in the step that reads it, as each call arrives |
