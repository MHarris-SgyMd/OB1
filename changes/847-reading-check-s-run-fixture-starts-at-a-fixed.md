# 847. reading-check's run fixture starts at a fixed instant, not the real clock — its "a run no tick has settled says how long ago it started" row had failed on main and every pull request from 2026-12-20 about 23:20Z (SMD-5576)

**What changed.** `fresh()` in `scripts/agent-runner/reading-check.ts` sets `r.startedAt` to 2026-12-14T14:00:00Z, beside the fixed `workEndedAt`, over the real-clock start `startRecord` gives it. The readings it is compared with are made at fixed dates (`LATER`, `LATER_STILL`), and the row holds that a run no tick has settled says how long ago it started (`report.ts`'s never-settled wording). The three lines are byte for byte those OB1 PR 1180 (SMD-5000 PR 2) carries, so that pull request merges over this one with no conflict.

**Why.** With the start on the real clock, a reading at `LATER_STILL` (2026-12-21T00:00Z) said the same as one at `LATER` once the clock came within a run's length of it, and the row failed on main and on every pull request from 2026-12-20 about 23:20Z (it passed at 23:20Z and failed at 23:30Z).

**Held.**
- The self-check passes 96 of 96, and under a clock moved by a preload (`Date` and `Date.now()` from a chosen instant) to 2026-12-14T15:00Z, 2026-12-20T23:45Z, 2026-12-21T00:30Z and 2027-06-01T00:00Z.
- Main's file under the same clocks: 96 of 96 on 2026-12-14, and 95 of 96 on 2026-12-20T23:45Z and 2027-06-01, the row above failing. So the moved clock reaches the check, and the fix is what holds it.
- With `report.ts` no longer saying how long ago an unsettled run started, the row fails (95 of 96): it still holds the wording.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|

**Not taken.** Moving `LATER` and `LATER_STILL`: the fixture's other rows read their dates, and the start is the only value that came from the clock (the moved-clock runs above show no other).
