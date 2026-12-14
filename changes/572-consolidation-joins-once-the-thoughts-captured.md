# 572. Consolidation joins once the thoughts captured before the period began are extracted, not extraction's whole pool — a steady inflow of writes no longer keeps it out of the period (SMD-4468)

**What changed.**

- `db/sleep.ts`:
  - **The backlog** (`backlogCut`): the thoughts captured before the period began (its start on the database's clock) that have no entity under extraction's key yet, except a write during the period dated today (pooled since the start, and not dated ahead as a stopped thought is). One not yet pooled counts by its date alone. Extraction's pool read for the join (`poolOf`, `backlogSince`) reads whether any is left (`backlogLeft`), in the same statement as the whole pool: the not-yet-pooled ones from the same scan, and an `EXISTS` over the pending and in-flight claims, which stops at the first. No other read asks for it.
  - **The join:**
    - Once the backlog is drained, consolidation joins beside extraction, saying `extraction has done the thoughts captured before the period began — consolidating beside it while it extracts the writes since`. Once the whole pool is drained it says `extraction drained — consolidating beside it`, as before.
    - The join past stalled thoughts is main's, unchanged: only once extraction holds nothing else.
    - The subject sweep, joined on the backlog alone, waits until extraction's whole pool drains or is joined past, or a statement holds extraction, as on main; it reads extraction's claims each poll meanwhile, and the whole pool only once they are empty.
    - The period still ends as before, once the pools drain.
  - On a brain before 093, the start's line and the unreadable-stalled-read line say what the join waits for.
- `db/README.md` and `deploy/README.md` describe the join, the sweep's wait, the limit, edits and board-sync's writes, the 00:00 UTC exception and a write landing after the join, the judge calls during an inflow, and that a period under a steady inflow ends only once the writes stop; `deploy/README.md` gives the log line and how a held join looks.

**Why.** `db/sleep.ts` started consolidation beside extraction only once `drained(pools.extract)` held, or the pool held nothing but stalled thoughts. 016's trigger pools each write as it lands, and extraction's follower claims at its polls, so under a steady inflow a thought was pending or in hand at nearly every poll. SMD-4384's review passes 2 and 3 measured consolidation joining only once the inflow stopped, with a thought every 4 s for 300 s: judgements 158 s late at the median and 306 s at most (405 s with heavier extraction), and 0 consolidated in 480 s with an embedding outage mid-inflow.

The maintainer's choices:
- **2026-11-19**, of the ticket's three options: the backlog drained. The other two:
  - "Caught up" never holds while extraction is always busy, as on stable at about 19 s a call.
  - A share of the period is SMD-3379's, and on its own would judge thoughts before their neighbours are extracted.
- **Review pass 2, the bound.** The first cut took every thought captured before the period began. Board-sync dates an observation at 00:00 UTC of its day and a ticket at the issue's creation, so nearly all its writes were backlog, and on a Linear-fed brain the change did little. The maintainer chose the day bound offered: thoughts dated before today, never extracted. ci-parity then failed [38], [38b] and [38s]: with no inflow, a thought captured today before the period no longer held the join, so consolidation started beside a long or stalled thought of today's, against SMD-2694's and SMD-3008's reviewed order. The bound kept takes the period's start, and leaves out only what the day bound was for:
  - a write during the period dated today, which no thought captured since can pair with under 029;
  - a thought already extracted that an edit pools again, which keeps its entities until its next extraction replaces them, a neighbour meanwhile, whenever the edit came (the period's re-derive sweep runs orphans only, and clears none). One whose extraction found no entity counts.

  A write during the period dated an earlier day (a ticket created then, an import carrying its dates) stays backlog, as a neighbour should. The exception is consolidate.ts's: two captures either side of 00:00 UTC, the earlier still in hand when the later is judged. A period that runs on through midnight reads yesterday's writes since as backlog from then.
- **Review pass 2, the join past.** Joining past the backlog's stalled thoughts cut the capture in hand and set the inflow aside for consolidation's whole drain: in pass 2's run, 215 s, a median extraction wait of 345 s against about 30 s on main. The join past is main's again.
- **Review pass 2, the sweep.** On a model server of one slot, the sweep's judge calls beside consolidation's were about half of what slowed extraction. It waits for the whole pool, as on main. Consolidation's own share of the slot is SMD-4495's.

**Limits named, not fixed:**
- **A backlog thought a pause has taken** (review passes 1 and 2, the maintainer's choice) — stalled, or stopped short of a stall — is dated behind the newer writes (SMD-3008). While they come faster than extraction takes them, extraction does not reach it, and the join waits for it, as on main.
- **A thought captured today before the period that the period itself first pools** (a fresh brain, an extraction key's switch; review pass 4), or that an edit pools again during it before it was ever extracted (review pass 5), counts as a write since: no one's neighbour under 029, but consolidation may start beside it, a long one included.
- **A thought whose extracted entities are all ones a sync names structurally** (review pass 5): under 053 the sync's `source:` row wins the pair, so the thought has no row under extraction's key even once extracted, and each edit of it pools a thought the backlog counts. A board-sync re-render of such a ticket holds the join until it is extracted again, as on main. Conservative, so named rather than loosened.
- **The join is one-way** (review pass 3): once consolidation has joined, a write dated an earlier day that lands after it (a ticket first synced, an import carrying its dates) is judged without a wait, and a newer thought judged before it is extracted misses its pair with it for good. Main has the same gap after its join, which under an inflow came seldom; pass 3's run-it saw 7 such claims with every fourth write dated three days back.

**Held.**

- test-live **[38c]**, a new section in the sleep shard. Its body is a function's, as the module is at TS2563's limit. Each case runs a capture every 300 ms, under the sync key, against one extraction worker at 400 ms a call. The inflow begins before the run, so no poll finds the pool drained.
  - **The inflow**, with the subject sweep on: six older notes two to seven days old, on the inflow's axis. While the inflow goes on, consolidation joins with the backlog's line and judges an inflow note while extraction still has work pending or in hand. "Extraction drained" is never said, and consolidation's first claim of the run comes after the backlog's last extraction finished. The subject sweep starts only once extraction's whole pool drains, here after the inflow ends. Every note is judged.
  - **The limit:** two backlog thoughts a pause has taken, one stalled (093's row seeded at three stalled stops) and one stopped once. No join of either kind comes during 8 s of inflow, and both are still pending. Every note is judged once the inflow ends.
  - **Board-sync's writes:** inflow notes dated 00:00 UTC today, and, once the period has begun, an older thought already extracted edited every 2 s under the sync key. Neither holds the join, the edited thought is pending at it, and an inflow note is judged during the inflow.
  - **An extraction model's switch:** sixteen older notes carrying only a retired key's entity, pooled again once the period has begun and dated a day ahead so extraction leaves them while the inflow lasts. No join comes during 8 s of inflow, all sixteen still to extract; once it ends they are extracted under the current key, no retired row left, and every note is judged.
- **Mutants**, each with the files backed up outside the tree and restored, and each failing a row:
  - same-day writes since counted as backlog;
  - edits counted as backlog;
  - the join reading the whole pool (main's rule);
  - the subject sweep not waiting;
  - the join at once;
  - the thoughts not yet pooled left out of the backlog;
  - another key's entities counted as extracted.
- One survives: a forward-dated claim (a stopped thought set last) read as a write since. It differs only for a stopped thought captured today before the period, which no row sets up.
- Pass 1's mutants on the backlog's stalled count, and on the restart before the backlog's join past, went with that code.
- [38], [38b] and [38s] hold the day bound's regression: ci-parity failed them under it, and passes with the bound kept.

**Measured after.** Review pass 1's run-it lane (`~/.cache/review-1120a/run/` on the maintainer's Mac) drove the real `run()` at shipped settings: capture 20 s, poll 5 s, follow 15 s, one worker, subject sweep on. The backlog was 20 older thoughts sharing an entity and an axis with the inflow, and the inflow was one capture every 4 s. Times are an inflow thought's wait from capture to its consolidation claim finishing. The cut measured bounded the backlog by the period's start and started the subject sweep at the join; for these scenarios (captures dated now, a backlog days old) the join came at the same point.

| Scenario | Branch median / max | Main median / max |
| -- | -- | -- |
| Inflow, 300 s | 12.8 / 20.2 s (71 of 74 during it) | 158.6 / 302.5 s (0) |
| Inflow with no vectors, so re-embed runs too | 44.4 / 74.2 s | 158.4 / 302.0 s |
| Extraction at 6 s a call, slower than the inflow | 206.3 / 280.8 s | 418.2 / 562.2 s |
| Embedding endpoint refusing for 70 s, 480 s of inflow | 106 of 119 consolidated | 0 of 119 |
| Inflow dated three days back | 158.0 / 303.3 s | 158.8 / 303.0 s |

- Extraction's waits matched main's in every scenario. The judge stub answered at once, so this table says nothing about sharing one slot.
- No consolidation claim came before an earlier-dated neighbour sharing an entity was extracted; that was computed from the database over every run.
- The last row is writes during the period dated an earlier day, which are backlog by design.
- Main's figures are one draw: it joins mid-inflow whenever extraction outruns the inflow and a poll finds the pool empty. Pass 3 measured main's first row at 18.2 / 108.3 s, joined at 112 s; the branch at 14.3 / 22.0 s, joined at 5.6 s.

Review pass 3's run-it lane (`~/.cache/review-1120c/run/`) drove 5d4f1179 the same way with a board-sync-shaped inflow: writes dated 00:00 UTC today every 4 s for 300 s, an older thought already extracted re-rendered every 30 s, 20 older thoughts.

| Scenario | Branch | Main |
| -- | -- | -- |
| No slot limit | joined at 55 s; consolidation 272.5 / 427.4 s, 18 judged during the inflow; extraction 14.1 / 50.5 s | joined at 305 s; 303.6 / 578.4 s, 0 during; extraction 14.6 / 50.7 s |
| One model slot | joined at 56 s; consolidation 551.6 / 870.1 s; extraction 62.7 / 79.3 s | joined at 307 s; 547.1 / 859.6 s; extraction 14.6 / 51.0 s |
| No inflow, a long thought of today's | "extraction drained" at 56.1 s, the period ending at 171.5 s | 56.0 s, 171.4 s |

- The one-slot row is SMD-4495's.
- With no inflow the branch behaves as main.
- Edits every 200 ms revoke about 90 leases on both trees; main joined only after the inflow (137 s), the branch at 5 s.

Review pass 2's run-it lane (`~/.cache/review-1120b/run/`) measured one model slot, with the subject sweep starting at the join. At a capture every 4 s, extraction waited 139 / 221 s against main's 34 / 95 s, with consolidation no sooner (633 against 628 s). With the sweep off it was 65 / 74 s. The sweep now waits; the rest is SMD-4495's.

Review pass 4's lanes (`~/.cache/review-1120d/`) measured 640dc5a5's poll read against main's at 1M thoughts: all unpooled 53 against 45–60 ms, 50k pending with no entity 382 against 374–412 ms, and 50k pending all with entities (edits, the `EXISTS` finding none) 494 against 372–404 ms. The sweep's wait reads extraction's claims at about 50 ms a poll. A fresh brain's first period (2,000 thoughts over ten days, captures every 4 s) made 0 of 2,220 consolidation claims before an earlier-dated neighbour was extracted.

Review pass 5's run-it lane (`~/.cache/review-1120e/run/`) drove a real model switch: 500 thoughts extracted and judged under model A, `--switch-key` to B, then the scheduler under B with captures every 4 s for 700 s. The branch joined at 420.8 s, 1.4 s after the backlog's last extraction under B; main at 515.9 s. Neither made a consolidation claim before an earlier-dated neighbour's re-extraction under B (0 of 674 each). Consolidation's key follows the model, so it re-judges the whole brain after a switch; joined earlier, its first pool held the backlog alone, and no inflow note was judged during the inflow (main judged 39 of 174). Escalated extractions record under the same key. With many edits pending at 1M thoughts the backlog's `EXISTS` alone took 200–370 ms on a quiet machine (a per-row form was no faster), paid each poll only until the join.

**Review passes.**

| Pass | Finding | Caught | Fix |
| -- | -- | -- | -- |
| — | The backlog's join past came at once, before SMD-3008's restart, failing [38b] | CI | d61d57d8; superseded in review pass 2 |
| 1 | A backlog thought a pause stopped short of a stall, dated behind the captures since, holds the join under an inflow faster than extraction | cold read | named as a limit (the maintainer's choice); [38c] holds it |
| 1 | Writes dated before the period, and edits, counted as backlog (158 / 303 s, as main) | run-it | named in pass 1; in pass 2 edits during the period, and same-day writes since, were taken out |
| 1 | The backlog's stalled count read unbounded survived every row | mutant | review pass 1; the count went with the join past in pass 2 |
| 1 | "Once the inflow ends, every note is judged" was not asserted | cold read | review pass 1 |
| 1 | The backlog read ran on claims-only polls and joined failed rows | cold read | review pass 1 |
| 1 | The before-093 lines, preflight's stalled-thought fix and the READMEs said "once extraction is drained" | walkthrough | review pass 1; preflight's back to main's with the join past |
| 1 | The docs left out the 00:00 UTC exception in places, the join-past line, the judge calls during an inflow and that such a period ends only once the writes stop | walkthrough | review pass 1 |
| 2 | The join past the backlog cut the capture SMD-3008's restart had just started, at shipped timings always (reproduced with a 3 s stub call) | cold read | review pass 2: the join past is main's |
| 2 | The join past under an inflow parked every capture for consolidation's whole drain: 215 s, extraction 345 s median against 30 s on main | run-it | review pass 2: the join past is main's |
| 2 | Board-sync dates its writes at 00:00 of their day or a ticket's creation, so nearly all were backlog | walkthrough | review pass 2: same-day writes during the period, and edits during it of thoughts already extracted, are no backlog |
| 2 | The day bound chosen released today's thoughts captured before the period, so with no inflow consolidation started beside a long or stalled thought, failing [38], [38b] and [38s] | CI | review pass 2: the period's start kept as the bound, with the two exceptions above |
| 2 | On one model slot, judging and the subject sweep during an inflow slowed extraction 4× with consolidation no sooner | run-it | review pass 2: the sweep waits for the whole pool; SMD-4495 filed |
| 2 | The docs said nothing of how a held join looks, which writes count as an inflow, or the one-slot cost; the join-past suffix contradicted its line; the 00:00 UTC exception was dropped in the Changelog | walkthrough | review pass 2 |
| 3 | The backlog read tested each row for an entity: at 1M thoughts 2× main's read pooled and 30× unpooled (3.5–6.9 s against 120 ms), about 13–20 s a poll at 10M | cold read | review pass 3: an `EXISTS` over the claims, and the unpooled by date alone |
| 3 | The docs said an edit before the period lost its entities to the re-derive sweep, which runs orphans only and clears none | walkthrough | review pass 3: edits hold nothing back whenever they came |
| 3 | [38c]'s edits were raw UPDATEs with no actor, read as live writes, so the period paused at each (the "starved" extraction at 200 ms was the pause) | cold read | review pass 3: edits under the sync key, and the edited thought asserted pending at the join |
| 3 | The sweep's wait read extraction's whole pool every poll, and never cleared on a join past | cold read | review pass 3: claims first, and joined past as on main |
| 3 | The join is one-way: a write dated an earlier day landing after it is judged against too early (7 claims with every fourth write dated three days back), which the docs' "all of them extracted by then" hid | run-it | named as a limit, in the docs and the Changelog |
| 3 | Main's "never joins during an inflow" is one draw: it joins whenever a poll finds the pool empty (18.2 / 108.3 s on pass 1's scenario) | run-it | review pass 3: said in Measured after |
| 3 | The held-join paragraph pointed at `--status`, which counts the whole pool; the Changelog's Upgrading named no signal; "a sync key's" was no defined term; the sleep.ts header sentence was garbled | walkthrough | review pass 3 |
| 4 | After an extraction model's switch every thought carries the old key's entities, so the backlog read none and consolidation joined at once, judging against the old model's for the whole re-extraction | cold read | review pass 4: an entity counts under extraction's key only; [38c]'s fifth case |
| 4 | The poll read's cost after pass 3: 0.9–1.0× main's at 1M thoughts, 1.2–1.3× with many edits pending; the sweep's wait about 50 ms a poll; a fresh brain's first period made 0 of 2,220 claims before an earlier-dated neighbour was extracted | run-it | said in Measured after |
| 4 | Today's thoughts that the period's first pool takes (a fresh brain, a key's switch) count as writes since, which the Record didn't name; "never" overstated main; the sleep.ts header and Pool doc overstated the entity test; a few sentences garbled | walkthrough | review pass 4: named as a limit, and reworded |
| 5 | A ticket whose extracted entities are all among its sync's structured ones has no row under extraction's key (053's `source:` rows win), so each re-render of it is backlog again and holds the join | cold read | named as a limit |
| 5 | A real model switch: no claim before a neighbour's re-extraction under the new key (0 of 674), but consolidation re-judging the whole brain left the inflow unjudged until its pool drained; with many edits pending the key condition costs the backlog read 200–370 ms at 1M thoughts | run-it | said in Measured after |
| 5 | The deploy/README key-switch sentence's "So does" read as dating it behind the newer writes; "need not end" read as permission; a few comments garbled; the [38c] fifth case's message overstated its 8 s check | walkthrough | review pass 5: reworded |

**Tidied while the files were open.** Comments and docs rewrapped to their files' widths; the join's comment points to `backlogCut` rather than repeating it; the Pool and poolOf docs reworded; db/README's long exceptions sentence split; the review table in pass order; [38c]'s unused `first` option removed, its status query one helper, and three of its comments and a message corrected.

**Contract.** No setting, flag or schema change: a `patch`. The scheduler's log gains one line. Consolidation now judges during an inflow, where before it waited for the inflow to end.
