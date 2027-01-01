#!/usr/bin/env bun
/**
 * sleep.ts — run the background passes in work periods: a period begins once
 * a pass has work and no live write has landed for --capture seconds, its
 * passes pause within --poll seconds of a live write until --capture seconds
 * pass with none, and it ends once its pools drain — the sleep scheduler,
 * "dolphin sleep" (SMD-1794, SMD-3379; the work period since 2.0.0, PR 1c-4b).
 * Its passes: re-embed, extraction, consolidation and, since SMD-3306 PR
 * 6b-2, the subject sweep (db/subject-sweep.ts) beside consolidation, and
 * since SMD-2298 PR 4b-3 re-tag (db/retag.ts) beside them.
 *
 *   bun db/sleep.ts --url postgres://… --follow     # a period whenever there is work, for ever
 *   bun db/sleep.ts --url …                         # one period, if there is work — until its pools drain, pausing for live writes — then exit
 *   bun db/sleep.ts --url … --dry-run               # the idle reading and each pass's pool; writes nothing
 *   await run({ url, follow: true, signal })         # in-process: import { run } from "./sleep.ts" (SMD-2304's engine shape)
 *   --capture SECONDS (20)   --abort-after SECONDS (60; at least extraction's 60 s stall floor)   --reembed-share SECONDS (120; 0 to 86,400, 0: alone until its pool drains)   --rescan SECONDS (3600; 60 to 86,400)   --poll SECONDS (5; at most 60)   --workers N (1, for each claim pass; the subject sweep runs one)
 *   --statement-timeout SECONDS (300; 0: the role's or database's own)   --work-mem MB (4)   --maintenance-work-mem MB (64)
 *   --max-wait SECONDS (60; 1 to 86,400)   among this process's calls waiting for a share of a model server's slots, consolidation's go first, and one queued this long goes first at the next turn — as the call ahead of it takes its slot — after older ones that go first; not a timeout (SMD-3379 PR 2c-2); also the most one stretch of extraction's calls holds consolidation and a model subject sweep back where they yield to it (SMD-4495)
 *   --dump-dir DIR (none)   each consolidation pass appends every verdict to DIR/<its pass key>.jsonl, consolidate.ts's --dump (SMD-3203)
 *   --retag on|off (on)   off keeps re-tag out of the periods — its check, its pool, its key on the row — the maintainer's opt-out (OB1_SLEEP_RETAG through the coordinator); re-tag is then a hand run's, a follower by hand not refused (SMD-2298 PR 4b-3)
 *   --quiet and --budget were removed in 2.0.0: either given is refused (2), naming what replaced it; OB1_SLEEP_QUIET and OB1_SLEEP_BUDGET are read by nothing
 *   exits 0 done — no work, or a period's pools drained — or --follow stopped by one signal · 1 one period whose re-embed was set down or aside, or gave way at its share, or caught up, with its pool left (SMD-4384), or with a pass a statement held (N9) or the subject sweep or re-tag held or set down, or no work but a backlog a model switch leaves aside or the sweep or re-tag held or set down, a pass that ended by itself with 0, or an uncaught error · 2 usage, configuration (a pass's start checked before the first period included, but the subject sweep's and re-tag's, which set each down), followers running outside sleep, or a pass's refusal (under --follow, all but a model, provider or lookup refusal at the start of a pass that got through its start earlier, which is retried — "Refusals" below) · 75 a migration seen — migrate.ts's lock held at two polls or the ledger moved since the start — which its supervisor runs again at once; a hand run is run again once it is done (SMD-3379 PR 1c-1) · 130 a signal before one period ended, or a second signal (at once)
 *
 * ── Work ────────────────────────────────────────────────────────────────────
 * A period begins once a pass has work and no live write has landed for
 * --capture seconds (SMD-3379 PR 1c-4b, draft 5's work period, which replaced
 * the quiet and the clock). The work is read whole at the process's start —
 * the baseline: each pass's pool, re-embed's backlog and extraction's
 * thoughts not yet in its pool among them, the subject sweep's pooling due,
 * re-tag's backlog, and the re-derive sweep's orphans — and every --rescan
 * seconds after; between, each
 * poll reads one EXISTS a claim pass, a row pending or in hand under its key,
 * which a capture queues in its own transaction (016; 113 the subject
 * sweep's, its pool named). The subject sweep's claims are read by date
 * (SMD-3306 PR 6b-2, the maintainer's choice): idle, one a claim would take
 * — pending, or a lease run out under its attempts, as its reaping makes it —
 * dated at or before now() is work, so a thought set back behind the rest —
 * 30 days ahead, after an outage it did not make, or a hang — begins no
 * period alone, and is asked in the next period other work begins, or at its
 * date (Working); a claim in hand is the sweep's work in a period alone, one
 * its run took since the period began, so another run's lease, a gone
 * scheduler's, or one an earlier period's run left stranded, its hand-back
 * failed, begins none and holds none open. A vector come since the last whole read — an audited
 * update whose diff says embedding_present true, the mender's or a re-embed's
 * — brings the next forward, at most once a VECTOR_FLOOR_S (60) after the end
 * of the last whole read or a period's end read, so within that and a poll; a
 * vector read once is not read again, and the rescan keeps its own clock
 * (SMD-3379 PR 1d): consolidation judges only a thought with a vector (029),
 * and its arrival queues no claim. What else no claim row shows — the orphans
 * a raw delete of a window or a replay leaves, re-embed's backlog — waits for
 * the rescan, or goes with a period other work begins (a thought's delete
 * leaves none: its lineage rows go with it, thoughts_drop_derivations); the
 * next poll reads whole after a live write or its limit cut the re-derive
 * sweep, a retried start refusal's wait, and a set-aside cleared. That sweep's census
 * reads one window of 10,001 lineage rows a whole read, an empty one moving
 * the place on, so on an idle brain an orphan k windows in is found at the
 * k-th whole read; a one-shot run, and the dry run, walk up to 100 windows,
 * having no later read. A pass held begins none: one a statement held
 * (Budget), re-embed set aside or down, the subject sweep held or set down
 * (Working) — a set-down re-armed at the next period's start, or by the next
 * rescan (the subject sweep's at its start's check by a rescan after the first whole
 * read, so the row says it), so one refused again begins no period every
 * poll; the subject sweep's hold read again each idle poll. Without --follow, a read that finds no work exits 0 —
 * at once, or once what it found has gone. The live write is read after the
 * work, so one landing during a whole read holds the gate. With work and a
 * live write inside the capture time the row reads `paused`, since the gate
 * closed.
 * A live write is a write the audit recorded (thought_audit, 008) through a
 * key whose kind is not `ingested` (set_agent_kind, 046). Every comparison is
 * on the database's clock, now().
 *  - A search is none (SMD-3315): a running pass costs a search 24–33 ms
 *    (SMD-3024's paired medians), so the passes go on through one. It reads
 *    no query_log; before 2.0.0 a logged search woke it, for a role granted
 *    the retired `sleep` group.
 *  - "Background" is the key's kind, not the work: board-sync's key is
 *    classified `ingested` on the stable brain, so its sync writes pause
 *    nothing; an unclassified key's do — reembed.ts's, ingest-records.ts's, a
 *    migration's backfill — until set_agent_kind(<name>, 'ingested') says
 *    they are background. The servers' vector mender marks its own writes
 *    background in the audit row (actor_context.background, SMD-2889), and
 *    they pause nothing either.
 *  - The passes it runs write no thought_audit row (extraction writes the
 *    entity tables; consolidation writes proposals and, since 084, relation
 *    facets with their lineage) and call no server, so its own work never
 *    pauses it — but re-embed's and re-tag's edits, which are audited and
 *    marked background (actor_context.background), read past as the
 *    mender's are (SMD-2679 PR 4b, SMD-2298 PR 4b-3).
 * Before 2.0.0 the brain fell asleep after --quiet seconds with no live write
 * and slept for --budget minutes at most; the figures behind the old 300 s
 * default are in this header at v1.9.0.
 *
 * ── Working ─────────────────────────────────────────────────────────────────
 * First the re-derive pass (SMD-1794's order, SMD-2679): rebuild_derived's
 * orphans-only sweep over the lineage rows whose artifact is gone — windows,
 * mentions, a vector or tags a raw delete or a replay took — through
 * rebuild.ts's sweepOrphans, at most 500 thoughts a period, no model, on a
 * connection of its own under the budget's session (Budget). It reads 10,001
 * lineage rows in id order a period, each period the next window once the one
 * before is swept whole — and each idle whole read that finds an empty one
 * (Work) — so a larger table is walked, said once — the place kept in the
 * process, so a restart begins again at the first.
 * A live write or a stop stops it between thoughts, its call in
 * hand given 2 s before it is cancelled on the server (pg_cancel_backend),
 * rolled back, the supersession lock let go; a call waiting on a lock gives
 * up after 2 s (lock_timeout), so no wait behind a row holds the lock past
 * it, and is passed over, its thought named. A live write ends the period
 * there, no pass started (Work). A thought whose call fails is passed over,
 * said in the summary, and tried again when the sweep comes round; a failure
 * of the sweep itself is said once and the passes go on; a replay's refusal
 * stops it, said once; a brain without 063, or a role without EXECUTE on the
 * function, is told once at the start and sweeps nothing — and the function
 * is SECURITY INVOKER over four groups' tables, so a role short of one of
 * those grants meets 42501 at the first call instead, said with the grant,
 * and the sweeps end for the process. Then the passes, in a fixed
 * order. Re-embed first (SMD-2679 PR 4b), alone, so the vectors consolidation
 * judges neighbours by are current (within its share, below: a backlog
 * longer than that, a model switch's, is re-embedded across turns, and
 * consolidation judges some neighbours on the old vectors meanwhile): only
 * when its backlog has work — rows
 * pending or in flight under the configured model's own key, thoughts not at
 * the model, finished rows whose thought has moved (reembed.ts's
 * reembedBacklog; another process's live lease, which its follower would not
 * claim, is not counted) — so an empty one starts no pass, and nothing probes
 * the embedding endpoint: its start is no check of the scheduler's (Refusals).
 * It runs until its pool drains, then stops after the thought in hand, and
 * extraction starts — or until it has had its share, alone (SMD-4384, the
 * maintainer's choices of 2026-11-19): REEMBED_SHARE_S (120 s,
 * --reembed-share, OB1_SLEEP_REEMBED_SHARE) on re-embed's clock, which a
 * live write's pause stops, its start counted, its isolation of an outage
 * below not counted, which its own cap bounds; a share spent mid-isolation
 * gives way once the isolation settles or is set down. Under a steady inflow
 * of thoughts with no vector its pool never drains — the follower pools
 * every 15 s, so one not yet pooled is always there — and before the share
 * it held the claim passes the whole period. It gives way after the thought
 * in hand, said, a model switch's backlog too, but only while a claim pass
 * has work — a claim pending or in hand, or thoughts not yet in extraction's
 * pool — so on a brain with nothing else to do it runs
 * on until its pool drains (review pass 1); nothing set down, nothing backed
 * off. Then the two take turns in the period (review pass 1, the
 * maintainer's choice: alternate turns): under an inflow the claim passes'
 * pools never drain either — extraction's follower pools every 15 s too —
 * so once they have run as long as the share with re-embed's pool not
 * drained, they wait at their turn gate between thoughts, windows and pairs,
 * as at a live write's pause, holding no claim between thoughts, and
 * re-embed runs alone again for its share, then they go on (review pass 2:
 * the first cut ended the period at each turn, soft-stopping them with calls
 * in hand, and consolidation joined again each turn). Either side hands over
 * sooner once caught up — re-embed with nothing pending or in hand, only
 * thoughts its follower has yet to pool; the claim passes with nothing in
 * hand and nothing pending since before the last turn floor, as 016's trigger
 * pools each capture at once — after TURN_FLOOR, the followers' own poll, so
 * under an inflow both keep up turn by turn (review pass 2, the maintainer's
 * choice). The claim passes' work is their claims, and thoughts not yet in
 * extraction's pool, read whole at most once a turn floor: on a fresh brain
 * no trigger pools a capture until extraction records its key. Each re-embed
 * turn has its own isolation cap, below, as a period had, and a re-embed set
 * down in the period for an outage is tried again at the claim passes' whole
 * turn's end, as a period's start would — not while SMD-4254's back-off sets
 * such an outage down at once, and no other kind (review passes 2 and 3).
 * The period ends as before, once the claim passes drain: drained a turn
 * floor or more into their turn, re-embed has had a turn first and, with
 * nothing to give way to, drained; drained sooner, what re-embed left begins
 * the next period, by the next idle poll's whole read of its own — re-embed's
 * claims are read by no poll between, and the rescan's clock is left be —
 * re-embed first again, and a one-shot run exits 1, its pool left, as at a
 * set-down. 0 is
 * no share and no turns: alone until its pool drains, as before. Anything
 * else that ends re-embed sets it down for that period —
 * refused at its start (a key, credit, the model not served, the egress
 * policy) or mid-pass (the provider refusing the request itself), its
 * provider not answering (the embedding endpoint can be down while chat
 * serves) — said, on the row (`aside`, its kind; the row's outcome failed for
 * a cause the operator mends, not for an outage; a thrown error's reason in
 * the log), the other passes running on; the next period tries it
 * again (Work), or for an outage the claim passes' whole turn's end (above).
 * But an outage that made the thought in hand a suspect — or a
 * suspect's alone (worker-bootstrap.ts's ProviderOutage.byThought), as when
 * a thought's call crashes the provider — is waited out mid-pass, said, the
 * provider probed every REEMBED_THOUGHT_PROBE_MS (5 s) from the wait's start
 * (SMD-4254, the maintainer's choice of 2026-11-18): up to
 * REEMBED_THOUGHT_WAIT_MS (120 s) a wait, and REEMBED_THOUGHT_PERIOD_MS
 * (240 s) of isolation a period — counted from the first such wait's start
 * until the suspects settle, the retries and probes between the waits
 * included. Once the provider answers the run retries the suspects one at a
 * time and fails the thought at its third outage alone, as a re-embed
 * follower by hand does. A crashing thought costs four waits — its batch's
 * outage, two alone, and the one it leaves once recorded failed — so it is
 * failed in one period if the provider is back under about 80 s after each
 * crash, and the backlog behind it re-embedded too if under about 60 s; a
 * crash of a few seconds costs about 20 s once. Past either limit re-embed is
 * set down as at any outage, said — past the cap between waits too, the
 * retry's call or probe in hand aborted and its thought set back — so the
 * claim passes are held 4 minutes and a poll at most a period from the first
 * wait's start, a live write's pause not counted. And it backs off by time
 * (the maintainer's decisions of 2026-11-18): a set-down at a limit with no
 * thought recorded failed alone in the isolation makes such an outage met in
 * the next REEMBED_THOUGHT_BACKOFF_MS (4 min) set re-embed down at once, as
 * before SMD-4254, said ("backing off"); the first one met after that is
 * waited out once more, a try, and a try ending at a limit backs off 8 min,
 * then 16, 32, then an hour at each (REEMBED_THOUGHT_BACKOFF_MAX_MS), until
 * re-embed drains or a suspect retried alone is recorded failed — the
 * crashing thought found — for the scheduler's life. So a crash
 * that ends between about 80 and 120 s is tried at 0, 8, 20, 40, … min, each
 * try held to the cap; one longer than the bound that ends, at 0, 6, 16, 34,
 * … min, each held to the bound, plus the wait for the provider to come back;
 * one that never ends, once, every period after finding the provider down at
 * its start. A try with a provider that hangs costs about 6 min (two
 * OB1_LLM_TIMEOUTs and the bound) when it hangs for good, about 8 (the two
 * and the cap) for a hang of about 240-360 s. The back-off spares the claim
 * passes, not the provider: a crasher outlasting the limits crashes it every
 * crash length, as before SMD-4254. At a limit's set-down and a backed-off one the
 * outage's suspects, handed back at the pool's front, are moved behind the
 * backlog pooled then, so the next periods re-embed it before claiming them
 * again; thoughts captured after land behind them, so under a steady inflow
 * each period still claims the crashing thought before its new captures, a
 * new note waiting about one crash length, and on an idle brain the move pays
 * at the next rescan. An endpoint simply down that a call first meets
 * mid-pass with a 5xx, a refused or reset connection or a timeout makes a
 * suspect too, and costs up to the bound once; the next period's start finds
 * it down and sets re-embed down at once.
 * An outage with no suspect — a 429, a 503, the model loading — and a wait at
 * its start set it down at once, as before. A statement past its timeout
 * holds it until a restart, as it holds any pass (Budget).
 * Before this, sleep needed no embedding endpoint, and a refused one would
 * have stopped the passes that do not use it. Its writes are marked
 * background, as the vector mender's are, so a vectorless row it gives a
 * vector pauses nothing. A model switch it will not make — the brain recording
 * an embedding model other than this stack's, at a period's start, in it, or
 * at an idle whole read with no other work — sets it aside, said and on the
 * row, which reads failed (briefly at each later period), the
 * others running on: they do not read the record. It is read again at each
 * period's start and each poll while aside: put right at a period's start,
 * re-embed runs in that period; at a poll, the set-aside clears and the next
 * period with work re-embeds. A brain with vectors from before migration 021,
 * which carry no model, re-embeds them in its first periods — one call a row,
 * a pause's abort setting the one in hand back — and the start line and
 * --dry-run count them (reembed.ts --dry-run before upgrading). The
 * extraction follower runs alone until no thought captured before the period
 * began is left to extract — none pending or in flight without an entity
 * under extraction's key, a write during the period dated today aside, and
 * none not yet pooled (backlogCut, SMD-4468) — because consolidation judges a
 * thought against neighbours that must be extracted first (consolidate.ts's
 * header; deploy/README.md's "Extraction alone on a backlog", a rule there
 * until now). The consolidation follower then joins it, beside it as the
 * coordinator's workers pass runs the two (SMD-2424): safe for what arrives
 * from then on, as a candidate was captured on an earlier UTC date (029) —
 * but across 00:00 UTC, consolidate.ts's exception, and a write dated an
 * earlier day landing after the join, which no read waits for. Until SMD-4468
 * the join waited for extraction's whole pool, which seldom drained while
 * writes kept arriving — 016's trigger pools each as it is written — so
 * consolidation joined only at a poll that found it empty, mostly once they
 * stopped. Where consolidation joins on the backlog, the subject sweep waits
 * for the whole pool, below. Where the judge's calls would take extraction's
 * turn — on a local chat endpoint the judge's model is not extraction's, so
 * each turn between them can load the other model, or extraction's background
 * share of its model is one slot — consolidation and a model subject sweep
 * yield to extraction from the start of either to the period's end: they wait
 * between calls while an extraction call is asked for or running, and
 * YIELD_GRACE_MS after; one stretch of extraction's calls holds them
 * --max-wait at most, then lets them through for a turn of YIELD_GRACE_MS
 * before holding them again (SMD-4495, the maintainer's rule: on a stub server
 * of one slot, SMD-4468's join took extraction's median wait from 26 s to
 * 64 s, and with two models and a 5 s load from 14 s to 439 s). With one
 * model, or on a hosted provider, and slots to spare, the judge runs beside
 * extraction. A limit stands (review passes 1 and 2, the
 * maintainer's choice to name it): a backlog thought a pause has taken is
 * dated behind the captures since, as below, so while they come faster than
 * extraction takes them it is not reached, and the join waits for it, as
 * before. It joins as well once extraction holds nothing but
 * thoughts that SLEEP_STALLED_JOIN (3) or more long hard stops in a row took
 * with no window saved between, and none saved since (migration 093's
 * `stalled` and `gained`, SMD-2694; long: the thought held a minute,
 * provider pauses aside, so short holds count none): a single window longer
 * than any run between stops — or a stop that keeps landing past the last
 * window, in the decider's call or the
 * write — which would otherwise hold consolidation back for as long as the
 * brain keeps pausing it. The cost is consolidate.ts's for an unextracted
 * neighbour: a newer thought judged meanwhile misses its pair with such a
 * thought, which is reached from its newer side only and not revisited.
 * Once taken, the decision holds for the rest of the period. Stalled thoughts
 * go last: every thought a stop has taken moves behind new captures as each
 * period begins — dated 30 days ahead, so a capture made during the period,
 * which a sync write's is, as it pauses nothing, goes ahead of them too
 * (SMD-3008; claims are taken by that date, which reads no clock). One that
 * lands while extraction has a stalled thought in hand, before consolidation
 * joins, would wait out the window, and the join with it: two polls reading
 * extraction with only stalled thoughts in hand and newer work pending
 * restart it, the stalled thought(s) moved behind that work, at most once a
 * minute. Once consolidation has joined, a stalled thought in hand keeps its
 * turn, and such a capture goes first at the next period; nor is a thought
 * still gaining windows, or a stall or two short of the join, stopped for
 * one. When consolidation joins past,
 * extraction is set aside — stopped, if in hand with a stalled thought —
 * until consolidation's pool drains, then resumes, so on a one-slot model the
 * judge is not left waiting behind the window. While consolidation waits for
 * its provider — at its start, or mid-pass (consolidate.ts's providerWait):
 * past its workers' pauses for a 5xx, a minute and more, at once for a model
 * gone missing or a call no probe answers — its pool cannot drain, and
 * extraction is let out for the newer work meanwhile, with one worker, at
 * most once a minute, then set aside again once it holds a stalled thought —
 * its own claims, by worker id, since this run began — or holds nothing and
 * nothing newer is left; the stalled thought(s) wait for consolidation
 * (SMD-3008): the judge model failing while the extraction model serves, as
 * both are on the one chat endpoint. A judge model missing at the start is
 * refused, as before. Each of these stops of the scheduler's own — the join's
 * set-aside (SMD-2694), the restart, the let-out's — and its hard stop of the
 * passes when one ends by itself, a follower is found outside or the
 * scheduler throws, is counted on the thought in hand as a cut, apart from its
 * stops, which say a paused period's aborts and the operator's second signal
 * (migration 101's `cuts`, SMD-3060): a cut stalls nothing, and a long
 * outage's cuts no longer read as pauses nor decide which held thoughts are
 * named; read on the row once the scheduler is restarted after 101. A stalled
 * thought is tried in every period once consolidation's pool drains, and
 * finished by the first run between pauses long enough for it.
 * A brain before 093, or a role that cannot read it, joins once the backlog is
 * extracted, never past a stalled thought, and the start says so; granted
 * later, the scheduler takes it up once restarted.
 * A failed row stays failed — the operator's --retry-failed.
 * Followers, not one-shot runs: a follower waits out a database restart or a
 * provider outage mid-period (SMD-2599), where a one-shot run fails the
 * thought in hand. Without --follow, a period that drains its pools stops the
 * followers and exits 0 — 1 when re-embed was set down or aside, its pool
 * left, a statement held a pass, or the subject sweep was held or set down;
 * one whose claim pass's provider is down at its start waits (re-embed's is
 * set down instead).
 * The subject sweep (SMD-3306 PR 6b-2), a following run of
 * db/subject-sweep.ts, gives each thought in the subject pool its own
 * subject, the rules' or the judge model's. It starts beside consolidation,
 * once extraction has drained or been joined past, once a period, and is not
 * stopped until the period ends (the maintainer's choice): its claims are
 * bounded by the period's start plus SET_BACK_AHEAD_MS (its claimsBy), so it
 * asks the thoughts pooled since and, once each, the thoughts it set back
 * before the period — 30 days ahead, after an outage they did not make, or a
 * hang — then waits as at an empty pool, a thought it sets back in the period
 * left for the next one other work begins, or for its date; the period's
 * drain reads its pool by that bound, its run's own claims in hand at any
 * date (review pass 1: a turn that stopped it once nothing was due stopped it
 * with its last due thought in hand, which then ran under a stopping run's
 * rules — N12's aborts and the probe after a timeout off, a transient error
 * after the stop asked again by a run begun afresh). Where no pool is named,
 * its first period names one at this stack's key — the judge model's
 * question, with OB1_SUBJECT_REASONING as the sweep reads it — and pools
 * every thought with no current subject, the rules first, then the judge
 * model for the rest; a pooling broken off is pooled again by the next. While
 * ob1_config names the rules' pool, the stack's other (`--subjects rules`, by
 * hand), it follows that, asking no model — the way to keep a judge model not
 * yet measured on the question out (the maintainer's choice). It never
 * switches a pool: while ob1_config names one that is neither, after a
 * rule's, the question's or the reasoning's change, the sweep is held
 * (`key`), said with the ways out — a --switch-key run by hand in the stack
 * to the judge model's pool, which its dry run counts first, or to the rules'
 * pool, or, where the reasoning alone tells the two apart,
 * OB1_SUBJECT_REASONING set back; while a garbage-judge alarm's trip holds
 * the scheduler's runs of this stack's judge model (judgeHeld), it is held
 * (`judge`) until a --judge-checked run by hand lifts that. Each hold, and
 * the pool it follows, is read before the start's check (no check runs
 * under a hold), at each idle poll, each period's start and as the sweep
 * ends, and said when it changes; a held sweep's pool is no work, and a
 * switch between the stack's two pools under a running sweep starts it again
 * under the one named. Anything else that ends it sets it down for the
 * period alone (the maintainer's choice), as re-embed's set-down does: a
 * refusal at its start, the scheduler's check's or a period's, by its kind;
 * any other end of its own `failed`, its lines saying why — the provider
 * refusing a question, a grant refused, the pool's name blanked under the
 * judge model's pool (under the rules' a blank name is none named, which the
 * sweep, started again under the judge model's pool, names), the database
 * lost past its start, its naming or pooling broken off, another judge
 * model's trip, a 0 unasked, a throw, a `key` refusal no hold bears out —
 * said, the period's outcome failed, the other passes running on, and the
 * next period or rescan tries it again. A statement past its timeout holds it
 * until a restart, as any pass (Budget). Its waits for the provider stamp no
 * failed: the row's waits say them. The period stays open while a claim in
 * its bound is left, so a thought set back past it in the wait — a hang, or
 * an outage it made no suspect of — leaves the period to end then.
 * Consolidation's judge calls, while the sweep's run asks the judge model
 * beside them, get their own limit and one of the sweep's calls (1,020 s with
 * the reasoning on, 420 s off; review pass 2, the maintainer's choice), read
 * as each call starts (review pass 3, the maintainer's choice): on a model
 * server of one slot a call of consolidation's waits out the sweep's call in
 * hand, and its own 120 s, counting the wait, timed calls out and failed
 * their claims. A switch to the judge model's pool lengthens the next call's,
 * and the sweep's end — held, set down, switched to the rules' pool —
 * shortens it. A hung judgement takes that long to notice, a pair at a time,
 * and a hung provider up to twice that, the probe after the call getting the
 * call's limit; the window in which a thought that hangs the provider is its
 * own grows with it. SMD-3379 PR 2b, which keeps a slot's wait out of the
 * limit, replaces it.
 * Re-tag (SMD-2298 PR 4b-3), a following run of db/retag.ts, gives each
 * thought whose tags are behind its text or their recipe the capture's tag
 * extractor's answer, one call to the metadata model a thought. It starts
 * where the subject sweep does, once extraction's whole pool has drained or a
 * statement holds it, once a period, stopped before the period ends only by
 * a key recorded under it (below): re-tag calls extraction's own model, so a capture's extraction goes
 * first, and it yields to extraction's calls wherever the judge's passes do
 * (SMD-4495's rule); where the judge's model is another on one local model
 * server it waits besides on the judge's calls, consolidation's and a model
 * subject sweep's, each turn between the two models able to load the other —
 * test-live [38t] measures it (the maintainer's choice of 2026-11-27:
 * measure, then decide). Its follower pools the backlog again at every pass
 * — no capture trigger feeds it; rebuild_derived's requeue does, which each
 * poll's claim read sees, and a whole read sees the rest — and the period
 * stays open until what is behind is re-tagged. Where ob1_config records no
 * re-tag key, the first period records this stack's — the metadata model and
 * this tree's tag prompt version — as a first run by hand does, and re-tags
 * the corpus behind it: on a brain whose captures were tagged under that
 * model, the thoughts tagged before 061 and the captures that fell back. The
 * dry run counts it. It never switches a key: while ob1_config records
 * another — a model changed in deploy/.env, a new prompt version — re-tag is
 * held (`key`), said with the ways out (a --switch-key run by hand under
 * this stack's model, which re-tags the corpus under its key; the model set
 * back where the recorded key is another model's at this prompt version; a
 * newer tree's key left to that tree), read before the start's check, at
 * each idle poll, each period's start and each poll while re-tag runs — its
 * run reads the key once, at its start, so a key recorded under it stops it
 * after the thought in hand, where it re-tagged the rest of its pass under
 * the key it began with (review pass 1). Anything else that ends it sets it down for the period alone,
 * the subject sweep's rule: its start's refusal by its kind, any other end of
 * its own `failed` — the provider refusing the request itself, its shape
 * check's stop among them — the others running on, re-armed at the next
 * period or rescan; a statement past its timeout holds it until a restart
 * (Budget). --retag off (OB1_SLEEP_RETAG=off) keeps it out, the maintainer's
 * opt-out, re-tag then a hand run's; so does a metadata model's name no row
 * carries (retagKeyUnfit), said once, as re-embed's is.
 *
 * ── Pausing ─────────────────────────────────────────────────────────────────
 * Every --poll seconds in a period the logs are read for a live write newer
 * than any seen — from 30 s before the last read that reached the gate,
 * within the capture time at the period's start: an audit row is dated at its
 * transaction's start, so a capture begun before a read and committed after
 * it is dated before it, and read as landing at that read (one blocked longer
 * is missed). Every such time is the database's to the microsecond, never a
 * Date's millisecond, so no read begins before the window another judged
 * (SMD-3245, PR 1c-4a). On one, the period pauses (SMD-3379 PR 1c-3b): its
 * gate (lease.ts' liveGate) closes, and the passes stay up and wait at it —
 * before a claim, between a long thought's windows, between a thought's pairs
 * — a worker between thoughts holding no claim, one mid-thought keeping its
 * claim and the windows answered; the row says `paused`. The gate opens once
 * --capture seconds have passed with no live write since the newest, the
 * passes going on. A closed poll starts, restarts, joins and sets aside
 * nothing; and a model call in hand longer than --abort-after (60 s) is
 * aborted (N12, lease.ts' abortInHand), its thought set back in the queue —
 * extraction keeping its answered windows and counting the stop on 093, which
 * stalls a window longer than every pause as a wake's stop did —
 * consolidation's none once CONSOLIDATE_ABORTS are made in a period's hour,
 * the subject sweep's once SUBJECTS_ABORTS are, its median call past the 60 s
 * (one poll with more workers may pass consolidation's; the sweep runs one).
 * N12 reaches none of the sweep's probes, as none of extraction's: the one
 * after a timeout and the one after an abort run to the call's own limit
 * (PR 6b-1's Not here). As the gate opens, the stopped
 * thoughts are moved behind the newer work first (stoppedLast).
 * A period ends once its pools drain (PR 1c-4b, draft 5's end-of-period
 * read): past consolidation's join, each poll reads the claims, one EXISTS a
 * pass, and with none pending or in hand the pools whole — consolidation's
 * work comes with no claim row as extraction finishes a thought (029) — the
 * passes stopping once every pass with work has drained or is held, the
 * subject sweep's pool read forward (Work), a held or set-down sweep's none. A live
 * write during the re-derive sweep ends the period, the passes not yet started. The
 * first live call is not spared: it is recorded after the model work it does,
 * so on a one-slot model it can queue behind the call in hand to that call's
 * end — nothing pauses the period before the call is recorded; N12's bound
 * holds only once it is.
 *
 * ── Budget ──────────────────────────────────────────────────────────────────
 * Each period runs under a budget (SMD-2679, SMD-1794's step 2) — its session
 * settings, stated here until SMD-1499 derives them from the brain's size;
 * the clock and its grace (--budget, 60 min) went with the quiet in 2.0.0
 * (PR 1c-4b, N11): a period runs until its pools drain, and a live write
 * pauses it. Each pass's own client opens its connections with
 * statement_timeout (--statement-timeout, 300 s), work_mem (--work-mem, 4 MB)
 * and maintenance_work_mem (--maintenance-work-mem, 64 MB) — the memory
 * settings Postgres's own defaults, which a server sized up for its awake
 * index would otherwise hand the background passes too; no pass builds an
 * index or vacuums yet, so the last bounds SMD-2918's heal ahead of it. A
 * startup setting beats the role's and the database's own, so a timeout of 0
 * is left out and theirs stands. The start's check runs under them. The
 * scheduler's own two connections take the memory settings and
 * statement_timeout 0, beating a role's or database's own: its poll reads the
 * pools — a scan of every thought — and a timeout there would end the
 * scheduler, not a pass. A statement past its timeout — a start-of-pass scan
 * the brain has outgrown, most likely — is cancelled (57014, in Postgres's
 * English words "statement timeout"; under another lc_messages it reads as
 * any error, and ends the scheduler as before): the pass ends, held until a
 * restart (N9, PR 1c-4b) — the scan that timed out is not run again on its
 * own — said with the setting to raise, the row's outcome failed; the other
 * passes go on, and the period ends once they drain. A held pass begins no
 * period and starts in none: extraction held, consolidation runs alone on
 * its pool as it stands, a newer thought's neighbours not all extracted;
 * consolidation held, extraction parked behind it resumes at once and never
 * joins past it. A changed setting needs the coordinator recreated, which is
 * the restart. A statement timeout in a claim pass's thought — at its
 * claim or in its processing — holds that pass the same way (re-embed's
 * since SMD-2679, extract's and consolidate's since SMD-2636 PR 4); the
 * subject sweep records the thought failed instead, and one at its claim
 * costs it the poll (subject-sweep.ts's overBudget, lostPoll). An
 * operator's pg_cancel_backend is 57014 too, "user request": no budget's,
 * it ends the scheduler as a pass that throws does, wherever it lands.
 * The settings go out as startup parameters, which a transaction pooler —
 * PgBouncer, a managed host's pooled endpoint — refuses: the scheduler
 * connects to Postgres directly, as the compose stack's does. The worker
 * key's lookup opens its one connection without them.
 * Under --follow the row carries the budget in force (`budget`: minutes 0, no
 * clock, and as `stops` the passes a statement holds) and each held pass in
 * `holds`, why `statement`, until null; one period with a pass held exits 1.
 * A row written before 2.0.0 — `slept.budget`, `slept.limit`, `resting` — is
 * still read (preflight/schema/workers.ts), for a rollback.
 *
 * ── Refusals ────────────────────────────────────────────────────────────────
 * Before its first period the scheduler runs each pass's start once (the
 * engines' `check`, SMD-2752): the banner, the egress gate, the tables, the
 * model's probe, the worker key, extraction's recorded key and the subject
 * pool's name. A refusal there ends it with 2 at once — a bad worker key, a
 * model not served, the judge's included, which a period would meet only once
 * extraction's backlog drained — but the subject sweep's, which sets it down
 * alone (SMD-3306 PR 6b-2, Working): its hold and the pool it follows read
 * first, its check runs in that pool's mode, and none under a hold. A provider that does not answer is no refusal: each pass waits for
 * it at its own start. The passes each period starts leave their banner to it,
 * and their end-of-run summary out (the counts and graph, scans the
 * scheduler would wait for at a period's end) — but the subject sweep, whose
 * summary line says what it asked in the period.
 * Every period starts its passes afresh, so each meets its start's refusals
 * again. Each says which it is (worker-bootstrap.ts's StartRefusal), and one
 * rule reads that and whether the pass got through its start in this process
 * (the check, or onPass):
 *  - one no retry mends — the worker key revoked (the environment is read
 *    once, and the registry does not unrevoke), the extraction key another
 *    process's --switch-key moved, the tables, the egress policy — ends the
 *    scheduler with 2;
 *  - the model not served, the provider refusing the call, or the key's lookup
 *    not naming it under an actor-only egress policy, at the start of
 *    a pass that got through its start earlier, is retried under --follow on
 *    SMD-2599's outage schedule, heartbeat:sleep failed and re-stamped
 *    through the wait, until a pass of a later period stamps: a model
 *    re-pulled, a 402 cleared by topping up credit, a gateway's passing
 *    401/403/404;
 *  - the same at a pass's first start, or a refusal mid-pass (the provider
 *    refusing the request itself, a key refused on a real call, or, since
 *    SMD-2636 PR 2, extract's or consolidate's outage wait finding its probe
 *    refused — a gateway's passing 404 among them), is the configuration's,
 *    as it is for a follower: it ends the scheduler with 2.
 *    So the same 402 or 401 ends it when it lands mid-pass, and is retried
 *    when a period's start meets it first;
 *  - any other code a pass ends with ends the scheduler;
 *  - but re-embed is none of these: its start is not checked, and whatever
 *    ends it — a refusal of any kind, at its start or mid-pass — sets it down
 *    for the period, or aside on a model switch (the follower exits 2 then;
 *    the scheduler reads the record itself), and a statement timeout holds it
 *    until a restart (Budget): none ends the period or the scheduler (Working);
 *  - nor is the subject sweep: whatever ends it, a refusal of any kind at its
 *    check, a period's start or mid-pass, holds it (another pool named, a
 *    trip) or sets it down for the period, the scheduler reading the holds
 *    itself, and a statement timeout holds it until a restart (Working);
 *  - nor is re-tag, by the sweep's rule: whatever ends it holds it (another
 *    key recorded) or sets it down for the period, and a statement timeout
 *    holds it until a restart (Working).
 *
 * ── Heartbeat ───────────────────────────────────────────────────────────────
 * `heartbeat:sleep` in ob1_config (db/pass-stamp.ts, SMD-2261): running in a
 * period, re-stamped at least every minute idle or in one, `failed` while a
 * pass's last word was (a provider still failing mid-pass, a refusal) — kept
 * into the next period until one of its passes stamps — ended when the
 * scheduler stops, a second signal included; `slept` carries the current or
 * last period's start and, once it is over, its end, on the database's clock
 * (SMD-2678); `waiting` names the passes waiting at their start for a
 * provider that does not answer, while one is, and `waitingMidPass` those
 * waiting mid-pass for one that stopped answering (SMD-2905); `refused` the start
 * refusal that ended it, so preflight's `sleep` row says each — not "its
 * passes running", nor "start it again", which would only refuse again
 * (SMD-2752); `paused { since }`, the period paused by a live write since
 * then, or, idle, its work held back by one (SMD-3379 PR 1c-3b; brain-info and
 * preflight read it, 1c-2); `holds`, the passes held out of its work, each
 * with why and until when (PR 1c-4a: re-embed set aside or down, a retried
 * start refusal; PR 1c-4b: a statement past its timeout, until null; SMD-3306
 * PR 6b-2: the subject sweep held, `key` or `judge`, or set down by its
 * kind, until null; SMD-2298 PR 4b-3: re-tag held, `key`, or set down by its
 * kind, until null); `reembedJob` and `retagJob`, the re-embed and re-tag keys
 * it runs, where it runs each, for preflight to tell its pass from a hand
 * follower's (SMD-2679 PR 4b-2, SMD-2298 PR 4b-2); `aside`,
 * re-embed set aside on a model switch, with the model the brain records and
 * this stack's, or down for the period, with what set it
 * down (SMD-2679 PR 4b); `held`, the thoughts
 * extraction holds back across its stops (a paused period's abort, a cut) —
 * how many, and the three most stalled with their stops, windows kept and
 * the scheduler's own cuts (101; read as none before it),
 * read at the first stamp idle or poll in a period, after each period, at
 * least every minute and before the row ends — so the row names a thought the
 * periods cannot finish (SMD-2694). The passes stamp through it, not their
 * own rows, so a period's end does not end a follower's row for preflight to
 * warn about, and preflight's consolidate pass row reads it as the scheduler
 * at work. Only --follow
 * stamps: one period leaves no row to go stale, as a one-shot pass does not.
 * Followers run outside sleep (the coordinator's workers, never beside it
 * there, or a hand run — a re-embed or re-tag follower, re-tag's not counted
 * where the scheduler runs no re-tag, which it is then the runner of) do not yield, so the two are alternatives: a run
 * refuses (2) while any of their heartbeats
 * is fresh — at its start, and at every poll idle or in a period, since a
 * follower brought up beside it stamps only past its own start probe — and
 * --dry-run names them, each with how to stop them and retire their rows
 * (SMD-2678). Under --follow a refusal, at the start too, ends the row on a
 * failure, its last period kept, so preflight names the followers keeping it
 * down. Preflight's `sleep` row reads this heartbeat, with its `slept` mark,
 * and the coordinator runs
 * `--follow` when OB1_PASSES names sleep (db/coordinator.ts, SMD-3476). The
 * start's reads, like a period's, wait out a database not answering yet, and
 * so does each pass's start at
 * every period, up to its first claim (SMD-2752).
 *
 * ── Not here ────────────────────────────────────────────────────────────────
 * The frozen-belief scan, decay relabelling and an HNSW heal are their own
 * tickets' passes (SMD-1722, SMD-1736, SMD-1632), as is the awake
 * latency under a period at 1M and 10M rows (SMD-1500's harness).
 * Of the subject sweep (SMD-3306 PR 6b-2): a setting that keeps it out —
 * the rules' pool, named by hand, keeps the judge model out, the rules still
 * run; its failed claims, said in its log alone, not on the row; a hold
 * lifted mid-period, read at the next period's start; the kind of an end of
 * its own past its start, which the row carries as `failed`, its log naming
 * the cause; the scheduler's dry run's count of the first pooling, which the
 * sweep's own dry run gives. A thought set back whose own error is a 429 or a
 * 503 — never failed, the maintainer's rule — costs each period other work
 * begins its pauses, about 65 s (review pass 2, run-it). A period longer than
 * 30 days — a first pooling past some 36,000 thoughts — leaves the captures
 * pooled after its 30th day past its bound, for the next. Its claim's lease is
 * renewed only before a timeout's probe, so a wait for a model slot that
 * SMD-3379 PR 2b brings can outlast it (review pass 2, run-it). Extraction's
 * own limit, 300 s a window, is not lengthened beside it: on a model server of
 * one slot a capture extracted mid-period behind a sweep call past about
 * 300 s times out, its claim failed for --retry-failed — the reasoning on, 2
 * of 200 measured calls, until PR 2b (review pass 3, run-it and walkthrough).
 * A hand run that asks the judge model — --subjects --switch-key,
 * --judge-checked — lengthens no limit of the scheduler's: run it while
 * preflight's `sleep` row reads idle, or retry the claims consolidation failed
 * beside it (the maintainer's choice). No row shows a hung judgement before its
 * limit has passed (review pass 3, walkthrough).
 * Of re-tag (SMD-2298 PR 4b-3): N12's cap a period's hour, which
 * consolidation's and the subject sweep's long calls have, and a tags call is
 * short. Preflight reads its holds, its set-downs and its run of the retag
 * pass since PR 4b-4, and deploy/README.md and db/README.md's Sleep say it
 * since PR 4b-5.
 */

import type { SQL } from "bun";
import { accessSync, constants, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { resolveEmbedConfig, type EmbedEnv } from "../server-portable/embed.ts";
import { DEFAULT_MAX_WAIT_S, installBackgroundSlots, MAX_MAX_WAIT_S, shareOf, slotsSettingFrom } from "../server-portable/slots.ts";
import { watchPassCalls } from "../server-portable/model-call.ts";
import { extractionKey, windowingFor } from "../server-portable/entities.ts";
import { consolidatePassKey, isDecideKey, PARTS_STORE_SQL, type PartsStoreRow, partsToPoolSql, staleToPoolSql } from "../server-portable/consolidate-decide.ts";
import { budgetWords, heldWords, NAME_CHARS, REEMBED_DOWN, reembedKeyUnfit, retagKeyUnfit, shellWord, SLEEP_HELD_NAMED, SLEEP_HOLD_WHY, SLEEP_STALLED_JOIN, STALE_AFTER_INTERVALS, type ReembedBackoff, type ReembedDown, type ReembedThoughtWait, type SleepAside, type SleepHeld, type SleepHold, type SleepHoldWhy } from "../server-portable/brain-info.ts";
import { run as runExtract, STALL_FLOOR_MS } from "./extract-entities.ts";
import { JUDGE_TIMEOUT_S, run as runConsolidate } from "./consolidate.ts";
import { JUDGE_WINDOW_KEY, judgeHeld, MAX_ATTEMPTS as SUBJECT_MAX_ATTEMPTS, readJudgeWindow, SET_BACK_AHEAD_MS, subjectsTimeoutS, sweepSubjects } from "./subject-sweep.ts";
import { subjectPoolKey, subjectReasoningOn } from "../server-portable/subject.ts";
import { cleanForDisplay } from "../server-portable/consolidate.ts";
import { reembedBacklog, run as runReembed } from "./reembed.ts";
import { run as runRetag } from "./retag.ts";
import { METADATA_PROMPT_VERSION } from "../server-portable/metadata.ts";
import { orphanCensus, sweepOrphans, type SweepResult } from "./rebuild.ts";
import { databaseUnavailable, outageWait, PERMANENT_REFUSALS, throughOutage, type StartRefusal, type StartResult } from "./worker-bootstrap.ts";
import { liveGate, MAX_WORKERS, sleepUnless, stopOnSignals, STOPPED_EARLY, type Admit, type InHandAbort, type PassStop } from "./lease.ts";
import { MIN_STAMP_EVERY_S, passStamper, type MalformedBlock, type PassOutcome, type PassStamper, type SleepMark } from "./pass-stamp.ts";
import { embeddingContract, MIGRATE_LOCK, MIGRATE_LOCK_HOLDER_SQL, MIGRATION_EXIT } from "./config.mjs";
import { startRefusalRemedy } from "./pass-remedies.mjs";
import { reembedKey, RETAG_BACKLOG_AS_KEY_SQL, retagHoldWays, retagKey } from "./pass-keys.mjs";
import { commandLine, consoleWriter, flagList, numberProblem, optionReader, type Writer } from "./cli.ts";
import { closeThenExit, databaseUrl, databaseUrlProblem, NO_DATABASE_URL, openSql, type SessionSettings } from "./connect.ts";

const FLAGS = { url: "one", capture: "one", "abort-after": "one", "reembed-share": "one", "max-wait": "one", rescan: "one", poll: "one", workers: "one", "statement-timeout": "one", "work-mem": "one", "maintenance-work-mem": "one", "dump-dir": "one", retag: "one", follow: "none", "dry-run": "none" } as const;
const HINTS = { url: "<postgres://…>", capture: "<SECONDS>", "abort-after": "<SECONDS>", "reembed-share": "<SECONDS>", "max-wait": "<SECONDS>", rescan: "<SECONDS>", poll: "<SECONDS>", workers: "<N>", "statement-timeout": "<SECONDS>", "work-mem": "<MB>", "maintenance-work-mem": "<MB>", "dump-dir": "<DIR>", retag: "<on|off>" };

/**
 * The flags v2.0.0 removed (SMD-3379 PR 1c-4b): the work period replaced the
 * quiet before a sleep and its clock. A run handed one is refused, naming
 * what replaced it, so a stale command line says why rather than "unknown".
 */
const REMOVED_FLAGS: Record<string, string> = {
  quiet: "--quiet (OB1_SLEEP_QUIET) was removed in v2.0.0: a work period begins once a pass has work and no live write has landed for --capture seconds (OB1_SLEEP_CAPTURE)",
  budget: "--budget (OB1_SLEEP_BUDGET) was removed in v2.0.0: a work period runs until its pools drain, and a live write pauses it; each pass's statement_timeout, work_mem and maintenance_work_mem stay",
};
/** How often a period's work is read whole while idle — the pools, re-embed's backlog, the re-derive sweep's orphans — beyond the claims each poll reads (`--rescan`, OB1_SLEEP_RESCAN, SMD-3379 PR 1c-4b). */
const DEFAULT_RESCAN_S = 3600;
/**
 * The least time between two whole reads a vector's arrival brings forward
 * (SMD-3379 PR 1d): a burst of vectors — the mender after an outage, a
 * re-embed of vectorless rows by hand — reads the work whole once a minute at
 * most, not every poll.
 */
const VECTOR_FLOOR_S = 60;
/** How often the logs are read in a period: the most a pass goes on claiming beside a live call before it pauses; a call in hand runs on, to N12's bound once paused. */
const DEFAULT_POLL_S = 5;
/**
 * How long the poll leaves re-embed waiting mid-pass on an outage that made the thought in hand a suspect (SMD-4254,
 * the maintainer's choice of 2026-11-18), from the wait's start, before it sets re-embed down for the period as at any
 * other outage. A provider a thought crashed comes back in seconds: its probe answering ends the wait, and the run
 * retries the outage's suspects one at a time and fails the thought at its third outage alone, where a set-down forgot
 * them and the thought, handed back at the pool's front, crashed the provider at every period's first claim. But
 * re-embed runs alone at a period's start, the claim passes starting only once it ends, so a wait with no bound would
 * hold extraction and consolidation for the period whenever the embedding endpoint is really down with a thought in
 * hand — what the set-down is for, as the chat endpoint can serve while the embedding one is down. Two minutes: a
 * crashed model server's restart, not an endpoint's outage. An endpoint simply down, first met mid-pass with a 5xx, a
 * refused or reset connection or a timeout, makes a suspect too, and costs up to this once, before the next period's
 * start finds it down and sets re-embed down at once. Each wait's own, from its start: REEMBED_THOUGHT_PERIOD_MS caps
 * the isolation they belong to. Exported for test-worker-bootstrap.ts's row on the shipped numbers.
 */
export const REEMBED_THOUGHT_WAIT_MS = 120_000;
/**
 * Each turn's length, in seconds, as re-embed and the claim passes take turns in a period (SMD-4384, the maintainer's
 * choices of 2026-11-19: a share of the period by time, 120 s, a model switch's backlog included; review pass 1:
 * alternate turns): re-embed alone first for this at most, its pool not drained, then the claim passes as long while
 * it has work, waiting at their turn gate in its turns; either hands over sooner caught up, after TURN_FLOOR (review
 * pass 2). --reembed-share, OB1_SLEEP_REEMBED_SHARE; 0 for no share and no turns, re-embed alone until its pool drains
 * as before. On re-embed's clock, a live write's pause not counted; re-embed's start (its probe, a model loading)
 * counted in its turn, its isolation of an outage that made a thought a suspect not — REEMBED_THOUGHT_PERIOD_MS caps
 * that, a turn — so the claim passes are held for the share plus REEMBED_THOUGHT_PERIOD_MS a turn at most, and the
 * thought in hand as it gives way. It gives way only while a claim pass has work: a claim pending or in hand, or
 * thoughts not yet in extraction's pool (review passes 1 and 2). About 400 vectors at 0.3 s each; under a steady inflow
 * of thoughts with no vector, re-embed's pool never drains (its follower pools every 15 s), and without a share
 * extraction ran 0 of 64 thoughts in 240 s (SMD-4384's measurement).
 */
export const REEMBED_SHARE_S = 120;
/**
 * The most re-embed spends isolating a turn (REEMBED_THOUGHT_WAIT_MS's waits; SMD-4254, the maintainer's choices of
 * 2026-11-18), begun again at each re-embed turn's start (SMD-4384; a period's before): an isolation counted from its
 * first such wait's start until its suspects settle (the follower's next drain not isolated — ProviderOutage.isolating)
 * or re-embed ends — the waits, and
 * the retries' calls and blame probes between them, where re-embed runs alone too. Past it re-embed is set down for the
 * period as at the bound, between waits too: there the call or probe in hand is aborted (abortInHand), its thought set
 * back, so the claim passes are held 4 minutes and a poll at most a period from the first wait's start. The bound is a
 * wait's, so without this a provider that keeps erring and coming back within it — a flapping endpoint, each error
 * making a suspect — would keep re-embed waiting, and the claim passes behind it, the whole period; and a cap on the
 * waits alone left a provider that hangs holding them two OB1_LLM_TIMEOUTs a retry besides (review pass 2: ~16 min a
 * period at the defaults). A crashing thought costs four waits (its batch's outage, two alone, then the outage it leaves
 * once recorded failed): under this cap it is failed in one period if the provider is back under about 80 s after each
 * crash (three waits, the retries between them a call each), the backlog behind it re-embedded too under about 60 s
 * (four). Longer crashes are set down at the cap, as before SMD-4254, and re-embed backs off (ThoughtWaitBackoff)
 * before it tries the thought again. A live write's pause does not count: the clock stops while the period's gate
 * is closed (review pass 3), as the wait's bound's does.
 */
export const REEMBED_THOUGHT_PERIOD_MS = 240_000;
/**
 * How often re-embed's follower probes its provider while waiting on such an outage under the scheduler, from each
 * wait's start (ReembedOptions' thoughtProbeMs, waitOutProvider's fixedProbeMs; SMD-4254, the maintainer's choice of
 * 2026-11-18): a fixed interval, no doubling and nothing carried from the last wait. The schedule a follower by hand
 * keeps (5, 15, 35, 75, 155 s, carried across waits nothing settles between) carried an isolation's waits past the
 * bound: a provider back 36-75 s after each crash waited 75 s, then 80 s, then the bound, every period. At 5 s a
 * crash of a few seconds costs about 20 s over its four waits, and a wait outlasts its provider by under 5 s.
 */
export const REEMBED_THOUGHT_PROBE_MS = 5_000;
/**
 * How long re-embed backs off after a try at a crashing thought ends at a limit, the first time (ThoughtWaitBackoff;
 * SMD-4254, the maintainer's decision of 2026-11-18 after review pass 3): 4 minutes, then 8, 16, … at each limit a try
 * reaches. By time, not periods: a period is capture-driven on a busy brain, about 30 s apart, and a back-off counted
 * in periods set re-embed down at once in a crash's own aftermath — the periods after a skipped one met the provider
 * still down from its crash — so a crash of 80 s or more still held the claim passes 40-63% of the time (review pass 3,
 * run-it). Doubling up to REEMBED_THOUGHT_BACKOFF_MAX_MS. It spares the claim passes, not the provider: a crasher
 * outlasting the limits is claimed by each period once the provider is back, and crashes it every crash length, as on
 * main (about 24 times an hour at 150 s a crash, 40 at 90 s). Exported for test-worker-bootstrap.ts's row on the
 * shipped numbers.
 */
export const REEMBED_THOUGHT_BACKOFF_MS = 240_000;
/**
 * The longest re-embed backs off after a try's limit (ThoughtWaitBackoff; SMD-4254 review pass 4): the window doubles
 * from REEMBED_THOUGHT_BACKOFF_MS — 4, 8, 16, 32 min — and is then held at an hour, the hourly rescan's scale, so a
 * crasher outlasting the limits is tried at most an hour after each try's limit; without it the next try after ten
 * limits was about 68 hours away. Exported for test-worker-bootstrap.ts's row on the shipped numbers.
 */
export const REEMBED_THOUGHT_BACKOFF_MAX_MS = 3_600_000;
/** The back-off's state on the scheduler's clock (ThoughtWaitBackoff.state): when it ends, and the back-off the next limit a try reaches begins. */
export type ThoughtWaitBackoffState = { until: number; nextMs: number };
/**
 * Re-embed's back-off from waiting out outages that made a thought a suspect (SMD-4254, the maintainer's decisions of
 * 2026-11-18): a crasher whose crash outlasts the limits cost the cap every period, where main set it down in a poll.
 * A try — a wait on such an outage met outside a back-off — set down at a limit, the bound or the cap, with no suspect
 * recorded failed alone in its isolation (`limited`), makes such an outage met before `until`, `windowMs` from then,
 * set re-embed down at once, as before SMD-4254 (`skipping`): 4 min (REEMBED_THOUGHT_BACKOFF_MS), then 8, 16, 32, then
 * an hour at each (REEMBED_THOUGHT_BACKOFF_MAX_MS, `maxMs`) — the first such outage met after `until` is waited out once
 * more, a try, and a try ending at a limit again doubles it, up to the ceiling.
 * By time, not by periods (review pass 3): see REEMBED_THOUGHT_BACKOFF_MS. Re-embed drained, or a suspect retried alone
 * recorded failed — the isolation worked, the crashing thought found — resets it (`reset`). For the scheduler's life,
 * not persisted: a restart tries at once. Pure: the scheduler passes its clock.
 */
export class ThoughtWaitBackoff {
  /** The back-off's end on the caller's clock; null while none has begun since the last reset. */
  until: number | null = null;
  /** The back-off the next limit a try reaches begins: `baseMs`, doubled at each, held at `maxMs`. */
  windowMs: number;
  constructor(readonly baseMs: number = REEMBED_THOUGHT_BACKOFF_MS, readonly maxMs: number = REEMBED_THOUGHT_BACKOFF_MAX_MS) {
    this.windowMs = Math.min(baseMs, maxMs);
  }
  /** Whether such an outage met at `now` sets re-embed down at once. */
  skipping(now: number): boolean {
    return this.until !== null && now < this.until;
  }
  /** A try set down at a limit at `now`: back off `windowMs` from now, and double it up to `maxMs`. Within a back-off none begins (false): only a try's limit begins one. */
  limited(now: number): boolean {
    if (this.skipping(now)) return false;
    this.until = now + this.windowMs;
    this.windowMs = Math.min(this.windowMs * 2, this.maxMs);
    return true;
  }
  /** Re-embed drained, or a suspect retried alone recorded failed: no back-off. */
  reset(): void {
    this.until = null;
    this.windowMs = Math.min(this.baseMs, this.maxMs);
  }
  /** The state while it backs off, or has since its last reset — `until` past then, a try due; null otherwise. */
  state(): ThoughtWaitBackoffState | null {
    return this.until === null ? null : { until: this.until, nextMs: this.windowMs };
  }
}
/**
 * The time after the newest live write before a period begins or paused
 * passes go on (SMD-3379 PR 1c-3b, 1c-4b): draft 5's 20 s until 1c measures
 * the gaps between a brain's live writes (`--capture`, OB1_SLEEP_CAPTURE).
 */
const DEFAULT_CAPTURE_S = 20;
/**
 * A call in hand longer than this while paused is aborted, the thought set
 * back (N12, SMD-3379 PR 1c-3b): at or above extraction's stall floor, so
 * each abort is a long stop (`--abort-after`, OB1_SLEEP_ABORT_AFTER, PR 1c-4a).
 */
const DEFAULT_ABORT_AFTER_S = 60;
/** The most of consolidation's calls aborted in a period's hour: neither a stall nor a failure ends one judged again and again (SMD-3379 PR 1c-3b, 1c-4b). */
const CONSOLIDATE_ABORTS = 3;
/**
 * The most of the subject sweep's calls aborted in a period's hour (SMD-3306 PR 6b-2), as consolidation's: its median
 * call, 71 s with its reasoning on, runs past --abort-after's 60 s, so uncapped each pause would abort the call in hand,
 * a thought asked again at every pause.
 */
const SUBJECTS_ABORTS = 3;
/**
 * The window CONSOLIDATE_ABORTS and SUBJECTS_ABORTS count in, an hour: a sleep ran an hour at most, the clock's
 * default, where a period runs until its pools drain — days on a backlog — and a cap per period would let every later
 * judgement hold the model through each pause (SMD-3379 PR 1c-4b, review pass 2).
 */
const CONSOLIDATE_CAP_WINDOW_MS = 3_600_000;
/**
 * How long after extraction's last call the judge model's passes still yield to it (SMD-4495): the writes and the
 * next claim between two of a worker's thoughts, or two of a thought's windows, take less, so the yield holds across
 * them.
 */
const YIELD_GRACE_MS = 1000;
/** The followers' own poll for new work, their bare --follow's. */
const PASS_FOLLOW_S = 15;
/** How far ahead the stopped thoughts are dated as a period begins (stoppedLast): past any period shorter than that, so every capture made during one is taken first (SMD-3008). */
const FORWARD_DAYS = 30;
/** The least time between two restarts of extraction for work that lands behind a stalled thought in hand (asleep(), SMD-3008). */
const RESTART_EVERY_MS = 60_000;
/** How far before a period began its live reads reach, for a write committed after it in a transaction begun before (asleep()). */
const WAKE_SLACK_S = 30;
/** The longest --poll: the idle wait is at most a minute, the heartbeat's floor, and a poll past it would break that. */
const MAX_POLL_S = 60;
/** The priority review's least interval (SMD-3671): its scan reads every pool holding a statement, so not every period. */
export const PRIORITY_REVIEW_EVERY_MS = 6 * 3600 * 1000;
/** A failed review is tried again after this, not the whole interval (review pass 1). */
const PRIORITY_REVIEW_RETRY_MS = 10 * 60 * 1000;
/** The window pass's rows a call (SMD-2011): ob1_close_windows' own default. */
const WINDOW_LIMIT = 500;
/** The window pass's calls a run at most: a backlog past WINDOW_LIMIT × WINDOW_ROUNDS is the next run's. */
const WINDOW_ROUNDS = 10;
/** A failed window pass is tried again after this. */
const WINDOW_RETRY_MS = 10 * 60 * 1000;
/** A pass's statement_timeout: a statement past it is cancelled (57014), and the pass is held until a restart (N9). 0 is none. */
const DEFAULT_STATEMENT_TIMEOUT_S = 300;
/** A pass's work_mem: Postgres's own default, which a server SMD-1499 sizes up would otherwise hand the background passes too. */
const DEFAULT_WORK_MEM_MB = 4;
/** A pass's maintenance_work_mem: Postgres's own default; no pass builds an index or vacuums yet, so it bounds SMD-2918's heal ahead of it. */
const DEFAULT_MAINTENANCE_WORK_MEM_MB = 64;
/** The largest clock an older scheduler's row can carry, a week (lastSlept reads its mark); --statement-timeout's, a day; the memory settings' in MB, Postgres's own bound (2^31 - 1 kB). */
const MAX_BUDGET_MIN = 10_080;
const MAX_STATEMENT_TIMEOUT_S = 86_400;
const MAX_MEM_MB = 2_097_151;
/**
 * A pass's own line about the stop the scheduler made it take, not the operator's signal: left out of the scheduler's
 * output. The subject sweep's are its own words (SMD-3306 PR 6b-2): its end after a stop, and a stop at the admit gate,
 * at the pool's lock, or before the pool was named or pooled.
 */
const PASS_STOP_LINE = /^\s*(stopping after the current thought|second signal — exiting now|stopped before the pass began|stopped after \d+ thought\(s\)|stopped at the admit gate|stopped at the subject pool's lock|stopped before pool \S+ was (named|pooled))/;

/**
 * The five passes, in their order: re-embed first, so the vectors consolidation judges neighbours by are current
 * (SMD-2679 PR 4b), within its share of a period (SMD-4384); the subject sweep beside consolidation (SMD-3306 PR 6b-2),
 * and re-tag beside them, on extraction's model once extraction has drained (SMD-2298 PR 4b-3).
 */
const PASSES = ["reembed", "extract", "consolidate", "subjects", "retag"] as const;
type PassName = (typeof PASSES)[number];

/**
 * One sleep scheduler's run — the CLI's flags, typed. `url` is required: each
 * pass opens its own pool from it (a follower's needs a connection per worker
 * and a spare), and the worker key resolves on one of its own. `sql`, when
 * given, is the caller's client for the scheduler's own reads and heartbeat
 * — two connections are enough — and never closed here; it keeps its own
 * settings, so open it with schedulerSession() for the memory settings and no
 * timeout, as the CLI and a URL alone do (SMD-2679). `signal` stops it as
 * the CLI's first signal does: the passes after the thought in hand. `onPass`
 * is handed the scheduler's stop as it begins (db/lease.ts's PassStop): the
 * first call is that stop; a second hard-stops the passes and returns the
 * release of their leases. `env` is what the passes read (process.env when
 * absent).
 */
export interface SleepOptions {
  url?: string;
  sql?: SQL;
  env?: Record<string, string | undefined>;
  /** How often the idle scheduler reads its work whole, in seconds (DEFAULT_RESCAN_S): --rescan (SMD-3379 PR 1c-4b). */
  rescan?: number;
  /** The time in seconds after the newest live write before a period begins or paused passes go on (DEFAULT_CAPTURE_S): --capture (SMD-3379 PR 1c-3b). */
  capture?: number;
  /** N12's bound in seconds (DEFAULT_ABORT_AFTER_S): --abort-after, at or above the stall floor (SMD-3379 PR 1c-4a). */
  abortAfter?: number;
  /** Each turn's length, in seconds, as re-embed and the claim passes take turns in a period (REEMBED_SHARE_S): --reembed-share, 0 for none (SMD-4384). */
  reembedShare?: number;
  /**
   * --max-wait, said at the start where given: the order of the slots' hook, which the CLI installs with it and run()
   * does not (SMD-3379 PR 2c-2, review pass 2: nothing showed the value in force).
   */
  maxWait?: number;
  poll?: number;
  workers?: number;
  follow?: boolean;
  dryRun?: boolean;
  writer?: Writer;
  signal?: AbortSignal;
  onPass?: (stop: PassStop) => void;
  /** The heartbeat's floor, MIN_STAMP_EVERY_S unless a test drives it faster. */
  minStampEveryS?: number;
  /** Extraction's stall floor (extract-entities.ts STALL_FLOOR_MS) unless a test drives it faster. */
  stallFloorMs?: number;
  /** The least time between two restarts or let-outs of extraction (RESTART_EVERY_MS) unless a test drives it faster. */
  restartEveryMs?: number;
  /** The passes' own poll for new work, in seconds (PASS_FOLLOW_S) unless a test drives it faster (SMD-3048). */
  passFollowS?: number;
  /** Each pass's statement_timeout in seconds (DEFAULT_STATEMENT_TIMEOUT_S), 0 for none: --statement-timeout. */
  statementTimeout?: number;
  /** Each pass's work_mem in MB (DEFAULT_WORK_MEM_MB): --work-mem. */
  workMem?: number;
  /** Each pass's maintenance_work_mem in MB (DEFAULT_MAINTENANCE_WORK_MEM_MB): --maintenance-work-mem. */
  maintenanceWorkMem?: number;
  /**
   * --dump-dir: a directory each consolidation pass appends every verdict to, one JSONL file per pass key
   * (passDumpFile), as consolidate.ts's --dump writes them. A decide-mode pass can then be read pair by pair, its
   * link step's answer included: a pair it caps may store nothing at all (SMD-3203).
   */
  dumpDir?: string;
  /** The poll in ms, in place of `poll`'s whole seconds, when a test drives the scheduler faster than its floor of a second (SMD-3196). */
  pollMs?: number;
  /** The rescan in ms in place of `rescan`'s whole seconds, when a test drives it faster. */
  rescanMs?: number;
  /** The sweep's thoughts a period in place of sweepOrphans' 500, when a test reaches its limit sooner (SMD-3379 PR 1c-4b). */
  sweepLimit?: number;
  /** The priority review's least interval in ms in place of PRIORITY_REVIEW_EVERY_MS (six hours), when a test runs it each period (SMD-3671). */
  priorityReviewEveryMs?: number;
  /** The capture in ms in place of `capture`'s whole seconds, when a test drives it faster. */
  captureMs?: number;
  /** N12's bound in ms in place of `abortAfter`'s whole seconds, when a test drives it faster: at or above the stall floor. */
  abortAfterMs?: number;
  /** The most of consolidation's calls N12 aborts in a period's hour, in place of CONSOLIDATE_ABORTS, when a test reaches the cap sooner. */
  consolidateAborts?: number;
  /** YIELD_GRACE_MS in place of its default, when a test drives the yield to extraction (SMD-4495). */
  yieldGraceMs?: number;
  /** The yield's cap in ms (SMD-4495): the CLI's --max-wait, or a test's, to reach it sooner; `maxWait`'s, else 60 s, unset. */
  yieldCapMs?: number;
  /** The most of the subject sweep's calls N12 aborts in a period's hour, in place of SUBJECTS_ABORTS, when a test reaches the cap sooner. */
  subjectsAborts?: number;
  /**
   * False keeps the subject sweep out of the scheduler — its start's check, its holds, its pool and its turn beside
   * consolidation — for a test of the other three passes' periods (SMD-3306 PR 6b-2). The CLI runs it.
   */
  subjects?: boolean;
  /**
   * False keeps re-tag out of the scheduler — its start's check, its hold, its pool, its turn beside consolidation and
   * its key on the row — the CLI's --retag off (OB1_SLEEP_RETAG through the coordinator), the maintainer's opt-out
   * (SMD-2298 PR 4b-3): re-tag is then a hand run's, a follower by hand included, which the scheduler does not refuse
   * beside it. A test of the other passes' periods passes it too.
   */
  retag?: boolean;
  /** Consolidation's judge call limit in seconds, in place of its own JUDGE_TIMEOUT_S, when a test reaches it sooner (review pass 2 of PR 6b-2). */
  consolidateTimeoutS?: number;
  /** The subject sweep's call limit in seconds, in place of its own subjectsTimeoutS, when a test reaches it sooner (review pass 2 of PR 6b-2). */
  subjectsTimeoutS?: number;
  /** The live read's slack in ms, in place of WAKE_SLACK_S, when a test reaches past it sooner. */
  wakeSlackMs?: number;
  /** The least time between two whole reads a vector's arrival brings forward, in ms, in place of VECTOR_FLOOR_S, when a test reaches it sooner (SMD-3379 PR 1d). */
  vectorFloorMs?: number;
  /** Re-embed's share in ms in place of `reembedShare`'s whole seconds, when a test reaches it sooner (SMD-4384). */
  reembedShareMs?: number;
  /** How long re-embed is left waiting on an outage that made a thought a suspect, in ms, in place of REEMBED_THOUGHT_WAIT_MS, when a test reaches it sooner (SMD-4254). */
  reembedThoughtWaitMs?: number;
  /** How long re-embed may isolate such outages in a period, its waits and the retries between them, in ms, in place of REEMBED_THOUGHT_PERIOD_MS, when a test reaches it sooner (SMD-4254). */
  reembedThoughtPeriodMs?: number;
  /** How often re-embed's follower probes on such an outage, in ms, in place of REEMBED_THOUGHT_PROBE_MS, when a test scales it (SMD-4254). */
  reembedThoughtProbeMs?: number;
  /** How long re-embed first backs off after a try at such an outage ends at a limit, in ms, in place of REEMBED_THOUGHT_BACKOFF_MS, when a test scales it (SMD-4254 review pass 3). */
  reembedThoughtBackoffMs?: number;
  /** The longest re-embed backs off after such a try, in ms, in place of REEMBED_THOUGHT_BACKOFF_MAX_MS, when a test reaches it sooner (SMD-4254 review pass 4). */
  reembedThoughtBackoffMaxMs?: number;
}

/** The scheduler's numbers, its flags' or their defaults. */
type Numbers = { capture: number; abortAfter: number; reembedShare: number; rescan: number; poll: number; workers: number; statementTimeout: number; workMem: number; maintenanceWorkMem: number };

/**
 * The memory settings, alone: what the scheduler's own two connections open
 * with too — its poll reads the pools, a scan of every thought — but no
 * statement_timeout, which there would end the scheduler (review pass 1).
 */
export function budgetMemory(n: Pick<Numbers, "workMem" | "maintenanceWorkMem">): SessionSettings {
  return { work_mem: `${n.workMem}MB`, maintenance_work_mem: `${n.maintenanceWorkMem}MB` };
}

/**
 * The scheduler's own two connections: the memory settings, and
 * statement_timeout 0 — a startup setting beats the role's and the database's
 * own, which there would end the scheduler on its poll's scan (review pass 2).
 * Each statement planned for its values (plan_cache_mode): a prepared range
 * read of thought_audit — vectorCome's, each idle poll — went generic from its
 * sixth call after a burst the statistics saw, a scan of every audit row from
 * then on (SMD-3379 PR 1d, review pass 1). A caller's own `sql` sets its own.
 */
export function schedulerSession(n: Pick<Numbers, "workMem" | "maintenanceWorkMem">): SessionSettings {
  return { statement_timeout: "0", ...budgetMemory(n), application_name: SCHEDULER_TAG, plan_cache_mode: "force_custom_plan" };
}

/**
 * Every connection of this process's scheduler and its passes, by name in
 * pg_stat_activity, so a migration's stop cancels their statements alone
 * (SMD-3379 PR 1c-1). A startup setting: it beats a URL's own (measured).
 */
export const SCHEDULER_TAG = `ob1-sleep ${crypto.randomUUID().slice(0, 8)}`;

/**
 * Each pass's session settings, from the budget's numbers: what every
 * connection of its own client opens with (connect.ts's `session`, SMD-2679).
 * A startup setting beats the role's and the database's own, so a timeout of
 * 0 is left out: theirs then stands (review pass 1).
 */
export function budgetSession(n: Pick<Numbers, "statementTimeout" | "workMem" | "maintenanceWorkMem">): SessionSettings {
  return { ...(n.statementTimeout ? { statement_timeout: `${n.statementTimeout}s` } : {}), ...budgetMemory(n) };
}

/**
 * A statement statement_timeout cancelled: 57014 in Postgres's words for it.
 * An operator's pg_cancel_backend is 57014 too, "due to user request": no
 * budget's, so it ends the scheduler as any error a pass throws does (review pass 1);
 * the scheduler's own, on a migration seen, ends it with 75 (SMD-3379 PR 1c-1).
 */
export const statementTimedOut = (e: unknown): boolean => (e as { errno?: unknown } | null)?.errno === "57014" && /statement timeout/i.test((e as Error).message ?? "");

/**
 * A pass's pool: its claim rows by status, and the thoughts a pass would add
 * to it; for extraction, `stalled` — of its pending and in-flight rows, those
 * SLEEP_STALLED_JOIN or more long hard stops in a row have taken with no
 * window saved between, and none since (migration 093, SMD-2694), 0 where the
 * scheduler cannot read them — and `stalledPending`, those of them pending
 * (SMD-3008); `stalledRead`, whether that read ran. `mine` counts the rows in
 * flight under this process's extraction worker ids (MINE) claimed since this
 * run began, and `stalledMine` those of them stalled: another's claim, or a
 * lease a scheduler gone left — on another host, or this container before a
 * restart — is no thought this one holds. `unlabelled`, re-embed's alone
 * (reembedBacklog's): of the unpooled, the vectors that carry no model.
 * `later`, the subject sweep's alone: its claims past the bound it is read
 * by, no work (subjectsPool). `backlogLeft`, extraction's alone, on a read
 * asked for it and not claims-only: whether any thought backlogCut takes is
 * pending or in flight, or any captured before the period is not yet pooled —
 * what consolidation's join waits for (SMD-4468).
 */
type Pool = { pending: number; claimed: number; failed: number; unpooled: number; stalled: number; stalledPending: number; stalledRead: boolean; mine: number; stalledMine: number; unlabelled?: number; later?: number; backlogLeft?: boolean };
/** Nothing for the pass to do: no row pending or in flight, and nothing to add. A failed row is the operator's. */
const drained = (p: Pool): boolean => p.pending + p.claimed + p.unpooled === 0;
/**
 * Extraction holds only thoughts whose single window outlasts every run
 * between pauses, or whose stops land past their last window: nothing to
 * add, and every row pending or in flight stalled. Consolidation
 * joins past them (SMD-2694), as it would never join behind them.
 */
const joinsPast = (p: Pool): boolean => p.unpooled === 0 && p.pending + p.claimed > 0 && p.pending + p.claimed === p.stalled;
/** Extraction's worker ids in this process (extract-entities.ts's `workerId`). */
const MINE = `extract-${hostname()}-${process.pid}-`;
/** Re-embed's worker ids in this process (reembed.ts's `workerId`). */
const REEMBED_MINE = `reembed-${hostname()}-${process.pid}-`;
/** The subject sweep's worker ids in this process (subject-sweep.ts's `workerId`, SMD-3306 PR 6b-2). */
const SUBJECTS_MINE = `subjects-${hostname()}-${process.pid}-`;
/** The work extraction has that no stall holds back: rows pending that are not stalled, and thoughts not yet in the pool (none in a claims-only read). */
const newerWork = (p: Pool): number => p.pending - p.stalledPending + p.unpooled;
/**
 * Extraction has only stalled thoughts in hand while newer work waits behind
 * them — a row pending that is not stalled, or a thought not yet in the pool:
 * a capture made during the period, which a sync write's is, as it pauses
 * nothing (SMD-3008). The pool is not all stalled, so consolidation
 * would not join past it either, and both waited out the window in hand.
 * In hand is this process's: a lapsed lease another left is not (review pass 2).
 */
const queuesBehind = (p: Pool): boolean => p.mine > 0 && p.stalledMine === p.mine && newerWork(p) > 0;

/**
 * 093's rows that speak for the thought as it stands and the windowing in
 * force: its fingerprint now (an edit makes a row of other text, which the
 * next claim replaces) and the worker's windowing, as extract-entities.ts
 * reads them before reusing a window.
 */
const currentProgress = (sql: SQL, sig: string) => sql`e.windowing = ${sig} AND e.fingerprint = COALESCE(t.content_fingerprint, content_fingerprint_of(t.content))`;

/** The most lineage windows a one-shot run's or the dry run's census walks: 100, about a million rows (review pass 3 of SMD-3379 PR 1c-4b). */
const CENSUS_WALK_WINDOWS = 100;
/**
 * Whether any window of the lineage table from `after` on holds an orphan,
 * each read one window of orphanCensus's (SMD-3379 PR 1c-4b, review pass 2):
 * the window that holds one, or null once the table's end is read — what a
 * one-shot run and the dry run read, which have no later read to walk on to.
 * At most CENSUS_WALK_WINDOWS, and not past a stop: on a table larger than
 * that, read whole it took minutes at 10M thoughts and hours at 1B, and a
 * first signal waited it out (review pass 3). Cut short, none found, the
 * place reached.
 */
async function orphansFrom(sql: SQL, after: string | null, signal?: AbortSignal): Promise<{ found: boolean; at: string | null }> {
  let at = after;
  for (let read = 0; read < CENSUS_WALK_WINDOWS && !signal?.aborted; read++) {
    const c = await orphanCensus(sql, { after: at });
    if (c.ids.length > 0) return { found: true, at };
    if (!c.windowed) return { found: false, at: null };
    at = c.last;
  }
  return { found: false, at };
}

/**
 * A subject pool's claim that a claim would take: pending, or claimed with its lease run out under its attempts, which
 * claim_thoughts reaps back to pending with its date (015) — a scheduler killed mid-thought leaves one; one run out at
 * its last attempt the reaping fails, no work (SMD-3306 PR 6b-2, review pass 1).
 */
const takeable = (sql: SQL) => sql`(status = 'pending' OR (status = 'claimed' AND ttl_expires_at < now() AND attempt_count < ${SUBJECT_MAX_ATTEMPTS}))`;
/** The instant a subject pool's claims are read by: `bound` (the database's clock, as text), or now(). */
const byWhen = (sql: SQL, bound?: string) => (bound === undefined ? sql`now()` : sql`${bound}::timestamptz`);

/**
 * The subject sweep's pooling due (SMD-3306 PR 6b-2): its pool not named, or named and its pooling unmarked, which
 * its run names and pools. Another pool named is the scheduler's `key` hold, read before this is.
 */
const poolingDue = (sql: SQL, job: string) => sql`(COALESCE((SELECT value FROM ob1_config WHERE key = 'subject_pool_key'), '') <> ${job}
    OR COALESCE((SELECT value FROM ob1_config WHERE key = 'subject_pool_filled'), '') <> ${job})`;

/**
 * The subject sweep's pool, read by an instant (SMD-3306 PR 6b-2, the maintainer's choices): a claim a claim would take
 * dated at or before it is work, one dated later none (`later`). Idle the instant is now(): a thought set back behind
 * the rest — 30 days ahead, after an outage it did not make, or a hang — begins no period alone, and waits for one other
 * work begins, or for its date. In a period it is the period's bound (its start plus SET_BACK_AHEAD_MS), the sweep's
 * claims bounded alike: each thought set back before the period is asked once in it, one set back in it waits for the
 * next. A claim in hand is work at any date, the probe after a timeout dating its claim ahead as it begins — with
 * `mineSince`, the claims this process's sweep took since then alone, the period's start, so another run's lease, or a
 * lease a scheduler gone left, holds no period open (review pass 1, run-it: one held the next period open its lease's
 * 20 minutes), nor one an earlier period's run of this process left stranded, its hand-back failed (review pass 2,
 * run-it: it began a period with nothing to do and held it open to its lease's end); `null`, none: idle no sweep runs,
 * so a claim in hand then is no work of the scheduler's, and goes back to the pool as its lease runs out. With neither,
 * every claim in hand, as the dry run shows them. A pooling due counts 1 unpooled.
 */
async function subjectsPool(sql: SQL, job: string, at: { bound?: string; mineSince?: Date | null } = {}): Promise<Pool> {
  const by = byWhen(sql, at.bound);
  const inHand = at.mineSince === undefined ? sql`` : at.mineSince === null ? sql` AND false`
    : sql` AND starts_with(worker_id, ${SUBJECTS_MINE}) AND claimed_at >= ${at.mineSince}::timestamptz`;
  const [r] = (await sql`
    SELECT count(*) FILTER (WHERE ${takeable(sql)} AND enqueued_at <= ${by})::int AS pending,
           count(*) FILTER (WHERE status = 'claimed' AND NOT COALESCE(ttl_expires_at < now(), false)${inHand})::int AS claimed,
           count(*) FILTER (WHERE ${takeable(sql)} AND enqueued_at > ${by})::int AS later,
           count(*) FILTER (WHERE status = 'failed')::int AS failed, ${poolingDue(sql, job)}::int AS n
      FROM thought_work_claims WHERE work_type = ${job}`) as { pending: number; claimed: number; later: number; failed: number; n: number }[];
  return { pending: Number(r.pending), claimed: Number(r.claimed), failed: Number(r.failed), unpooled: Number(r.n), later: Number(r.later), stalled: 0, stalledPending: 0, stalledRead: false, mine: 0, stalledMine: 0 };
}

/**
 * The re-tag pass's pool (SMD-2298 PR 4b-3): its claims under its key by status, and as `unpooled` the backlog its
 * pool step adds or puts back — db/pass-keys.mjs's RETAG_BACKLOG_AS_KEY_SQL with the key as the target, the backlog a run
 * recording it finds, which while the key is recorded is the recorded key's, and before a first period records it is
 * what that period re-tags. The backlog read first: a thought the pass pools between the two reads is counted twice
 * for a poll rather than nowhere (consolidation's parts' rule). A failed claim is the operator's, as every pass's is.
 */
async function retagPool(sql: SQL, job: string): Promise<Pool> {
  const [b] = (await sql.unsafe(RETAG_BACKLOG_AS_KEY_SQL, [job])) as { unpooled: number; due: number }[];
  const [c] = (await sql`
    SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending, count(*) FILTER (WHERE status = 'claimed')::int AS claimed,
           count(*) FILTER (WHERE status = 'failed')::int AS failed
      FROM thought_work_claims WHERE work_type = ${job}`) as { pending: number; claimed: number; failed: number }[];
  return { pending: Number(c.pending), claimed: Number(c.claimed), failed: Number(c.failed), unpooled: Number(b.unpooled) + Number(b.due), stalled: 0, stalledPending: 0, stalledRead: false, mine: 0, stalledMine: 0 };
}

/**
 * The thoughts consolidation's join waits for (SMD-4468, the maintainer's choices): captured before the period began
 * (`since`, the database's clock) and not extracted. 029 pairs a thought only with thoughts captured on an earlier UTC
 * date, so once these are extracted every neighbour of a thought captured since is, but across 00:00 UTC
 * (consolidate.ts's exception) and a write dated an earlier day landing after the join, which no read waits for.
 * A pooled thought that has an entity under extraction's key is extracted whatever its claim says: an edit pools it
 * again (016), and it keeps its entities until its extraction replaces them — a neighbour meanwhile, board-sync's
 * re-rendered tickets among them (review pass 3: the period's re-derive sweep runs orphans only, and clears none).
 * Another key's entities count for nothing: after an extraction model's switch every thought carries the old key's
 * until re-extracted, and consolidate.ts asks that such a backlog drain first (review pass 4: read by any entity, the
 * join came at once and judged against the old model's for the whole re-extraction). One whose extraction found no
 * entity counts. A write during the period dated today — board-sync's observation of the day, dated 00:00 UTC — is no
 * neighbour of a thought captured since, and holds nothing back (review pass 2): pooled since the start and not dated
 * ahead (a stopped thought set last, SMD-3008, stays backlog). That window also takes in today's thoughts that
 * extraction's first pool, or stoppedLast's dating them now again, pools since the start: no one's neighbour either, so
 * only the join's order beside them moves. One not yet pooled counts by its date alone: on a fresh brain or after a
 * key's switch every thought is, and a per-row entity test across them cost 30 times main's read at 1M thoughts (review
 * pass 3).
 * Over `t`, a thoughts row, and `c`, its claim row under extraction's key.
 */
const backlogCut = (sql: SQL, since: string, job: string) =>
  sql`t.created_at < ${since}::timestamptz AND NOT EXISTS (SELECT 1 FROM thought_entities te WHERE te.thought_id = t.id AND te.extraction_key = ${job})
      AND NOT ((t.created_at AT TIME ZONE 'UTC')::date = (now() AT TIME ZONE 'UTC')::date AND c.enqueued_at >= ${since}::timestamptz AND c.enqueued_at <= now())`;

/**
 * A pass's pool, read as its own --status reads it: extraction's universe is
 * every thought (enqueue_thoughts adds those with no row under the key);
 * consolidation's is migration 029's consolidation_pool; the subject sweep's,
 * subjectsPool's. Consolidation's `unpooled` also counts the thoughts its
 * pool step would pool again: for a stale proposal, in either mode, and under
 * a decide-mode key for a settled part that waits (below). Extraction's with `backlogSince` (ISO text of the
 * database's clock: a period's start), not claims only, carries
 * `backlogLeft`: whether a thought captured before the period is still to
 * extract, backlogCut's exceptions aside (SMD-4468): every neighbour of a
 * thought captured since, and today's thoughts pooled before the period, so
 * consolidation does not start beside a long thought of today's.
 */
async function poolOf(sql: SQL, pass: PassName, job: string, stalledUnder?: string, unread?: (e: Error) => void, claimsOnly = false, mineSince?: Date, backlogSince?: string): Promise<Pool> {
  if (pass === "subjects") return subjectsPool(sql, job, { mineSince });
  if (pass === "retag") return retagPool(sql, job);
  // Re-embed's is its own backlog read (reembed.ts): the rows pending or in
  // flight, and what a first pool would add — the thoughts not at the model,
  // and the finished rows whose thought has moved (SMD-2679 PR 4b).
  // With `mineSince`, only the leases this process can work count:
  // another's live lease is not its follower's to claim (review pass 1).
  if (pass === "reembed") {
    const b = await reembedBacklog(sql, job, mineSince === undefined ? undefined : { prefix: REEMBED_MINE, since: mineSince });
    return { ...b, stalled: 0, stalledPending: 0, stalledRead: false, mine: 0, stalledMine: 0 };
  }
  // A claim made before this run began is not its own, though it carries this
  // process's worker id: a container restarted in place keeps its hostname and
  // pid, and its last run's lease lives on for its TTL (post-merge review).
  const since = mineSince === undefined ? sql`'-infinity'::timestamptz` : sql`${mineSince}::timestamptz`;
  // Decide mode's settled parts (SMD-4446 PR 2b-2, review pass 1): the thoughts the pass's pool step would pool
  // again for a part that waits are consolidation's work, with no claim row to show it until that step has run.
  // They are counted with the thoughts not yet in the pool, so a period begins for them, and none ends before the
  // pass has pooled them (unread, no period began for one on an idle brain, and a period could end between the
  // pass's start and its first pool step). Read BEFORE the claims: a thought the pass pools between the two reads
  // is then counted twice for a poll, where the other order counted it nowhere and the pool read drained. So is
  // a thought with no claim under the key yet that holds such a part, by this read and by the pool's, until the
  // pass has pooled it: the number said is one high for it, and the period begins all the same. A judge-mode pass
  // pools nothing for a part, so its key reads none; nor does a claims-only read.
  //
  // So are the thoughts it would pool again for a stale proposal (SMD-4446 PR 4, review pass 1), in either mode:
  // a request (175) queues no claim for the proposal it sets stale, and one a rebuild requeued under another judge's
  // key has none under this one. Unread, an idle brain read drained with such a proposal waiting, and no period
  // began for it. The pass's own read (staleToPoolSql), a judge-mode pass that reads the parts leaving the pairs
  // it leaves. One count over both reads, a thought that is in each counted once.
  let forParts = 0;
  if (pass === "consolidate" && !claimsOnly) {
    const [store] = (await sql.unsafe(PARTS_STORE_SQL)) as PartsStoreRow[];
    const reads = Boolean(store.has) && Boolean(store.reads), decide = isDecideKey(job);
    const again = [`SELECT id FROM (${staleToPoolSql(!decide && reads)}) s`, ...(decide && reads ? [`SELECT id FROM (${partsToPoolSql()}) w`] : [])];
    forParts = Number(((await sql.unsafe(`SELECT count(*)::int AS n FROM (${again.join(" UNION ")}) x`, [job])) as { n: number }[])[0].n);
  }
  // One statement, so one snapshot: read apart, a claim made between the two
  // reads counted neither claimed nor unpooled, and a pool just being claimed
  // read drained — extraction resumed 14 ms after consolidation joined, before
  // it had judged (review pass 5).
  // `claimsOnly` skips the thoughts not yet in the pool, a scan of every
  // thought for extraction: read every poll while consolidation waits on its
  // provider, where the capture trigger keeps it near nought (SMD-3008).
  // The backlog (SMD-4468) in the same statement: its unpooled from the same
  // scan, by date alone, and its claims an EXISTS over those pending or in
  // flight, which stops at the first — the join reads only whether any is left
  // (review pass 3: counted, a 10M backlog's read took seconds a poll). Not on a
  // claims-only read, which no join reads, kept cheap (review pass 1).
  const bounded = pass === "extract" && backlogSince !== undefined && !claimsOnly;
  const before = bounded ? sql`t.created_at < ${backlogSince}::timestamptz` : sql`false`;
  const unpooled = claimsOnly
    ? sql`SELECT 0 AS n, 0 AS bn`
    : pass === "extract"
    ? sql`SELECT count(*)::int AS n, count(*) FILTER (WHERE ${before})::int AS bn FROM thoughts t WHERE NOT EXISTS (SELECT 1 FROM thought_work_claims c WHERE c.thought_id = t.id AND c.work_type = ${job})`
    : sql`SELECT count(*)::int AS n, 0 AS bn FROM consolidation_pool(${job})`;
  const backlogClaims = bounded
    ? sql`SELECT EXISTS (SELECT 1 FROM thought_work_claims c JOIN thoughts t ON t.id = c.thought_id
                          WHERE c.work_type = ${job} AND c.status IN ('pending', 'claimed') AND ${backlogCut(sql, backlogSince, job)}) AS bl`
    : sql`SELECT false AS bl`;
  const [by] = (await sql`
    WITH u AS (${unpooled}), b AS (${backlogClaims})
    SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending, count(*) FILTER (WHERE status = 'claimed')::int AS claimed,
           count(*) FILTER (WHERE status = 'failed')::int AS failed, (SELECT n FROM u) AS n, (SELECT bn FROM u) AS bn,
           count(*) FILTER (WHERE status = 'claimed' AND starts_with(worker_id, ${MINE}) AND claimed_at >= ${since})::int AS mine,
           (SELECT bl FROM b) AS bl
      FROM thought_work_claims WHERE work_type = ${job}`) as { pending: number; claimed: number; failed: number; n: number; bn: number; mine: number; bl: boolean }[];
  // Read only where the start found 093's table readable (stalledUnder, the
  // windowing). One gone or refused since reads none stalled, said by the
  // caller, so the scheduler joins once the backlog is extracted rather than ends
  // (review pass 2: the read ran inside reading(), which rethrows it).
  let s = 0, sp = 0, sm = 0, read = false;
  if (pass === "extract" && stalledUnder !== undefined) {
    try {
      [{ s, sp, sm }] = (await sql`
        SELECT count(*)::int AS s, count(*) FILTER (WHERE c.status = 'pending')::int AS sp,
               count(*) FILTER (WHERE c.status = 'claimed' AND starts_with(c.worker_id, ${MINE}) AND c.claimed_at >= ${since})::int AS sm
          FROM thought_work_claims c
          JOIN extraction_progress e USING (thought_id, work_type) JOIN thoughts t ON t.id = c.thought_id
         WHERE c.work_type = ${job} AND c.status IN ('pending', 'claimed') AND e.stalled >= ${SLEEP_STALLED_JOIN} AND e.gained = 0 AND ${currentProgress(sql, stalledUnder)}`) as { s: number; sp: number; sm: number }[];
      read = true;
    } catch (e) {
      const code = (e as { errno?: string; code?: string }).errno ?? (e as { code?: string }).code;
      if (code !== "42P01" && code !== "42501") throw e;
      unread?.(e as Error);
    }
  }
  const whole: Pool = { pending: Number(by.pending), claimed: Number(by.claimed), failed: Number(by.failed), unpooled: Number(by.n) + forParts, stalled: Number(s), stalledPending: Number(sp), stalledRead: read, mine: Number(by.mine), stalledMine: Number(sm) };
  return bounded ? { ...whole, backlogLeft: by.bl === true || Number(by.bn) > 0 } : whole;
}

/**
 * The thoughts extraction holds back across its stops: pending or in flight,
 * a hard stop counted on them (093), of the text and windowing in force —
 * how many, and the SLEEP_HELD_NAMED most stalled, then most stopped: by a
 * paused period's aborts (before 2.0.0, the wakes too), the scheduler's own
 * cuts counted apart (101, SMD-3060) and only said — none where `cuts` is
 * not there to read (a brain before 101).
 */
async function heldBack(sql: SQL, job: string, sig: string, cuts: boolean): Promise<SleepHeld> {
  const rows = (await sql`
    SELECT e.thought_id::text AS id, e.stops, CASE WHEN e.gained > 0 THEN 0 ELSE e.stalled END AS stalled, (SELECT count(*)::int FROM jsonb_object_keys(e.parts)) AS kept, e.windows,
           ${cuts ? sql`e.cuts` : sql`0`} AS cuts, count(*) OVER ()::int AS total
      FROM extraction_progress e JOIN thought_work_claims c USING (thought_id, work_type) JOIN thoughts t ON t.id = c.thought_id
     WHERE e.work_type = ${job} AND c.status IN ('pending', 'claimed') AND e.stops > 0 AND ${currentProgress(sql, sig)}
     ORDER BY 3 DESC, e.stops DESC, e.thought_id LIMIT ${SLEEP_HELD_NAMED}`) as { id: string; stops: number; stalled: number; kept: number; windows: number | null; cuts: number; total: number }[];
  return { total: rows[0]?.total ?? 0, thoughts: rows.map(({ total: _t, ...r }) => ({ ...r, windows: r.windows ?? null })) };
}

/** How often a migration's stop cancels a statement of this process's waiting on a lock, until the run has returned. */
const CANCEL_EVERY_MS = 250;

/**
 * A migration in progress — migrate.ts's ob1:migrate lock (SMD-3379 PR 1a),
 * its holder named — and the ledger's newest name and row count: what the
 * scheduler waits out at its start and watches each poll (PR 1c-1).
 */
async function migrationState(sql: SQL): Promise<{ holder: string | null; ledger: string }> {
  // The ledger first: a migration that commits between the two reads is then seen by the lock's, or
  // next time by the ledger's, never baselined as applied before it began (review pass 1). Its count
  // beside its newest name: a stranger's row named past the core's hides no new core file (review pass 2).
  // No ledger (a schema applied by hand): nothing to read, and no crash at the start (review pass 4, run).
  const [{ has }] = (await sql`SELECT to_regclass('public.schema_migrations') IS NOT NULL AS has`) as { has: boolean }[];
  const [l] = has ? ((await sql`SELECT max(name) AS newest, count(*)::int AS n FROM public.schema_migrations`) as { newest: string | null; n: number }[]) : [];
  const [h] = (await sql.unsafe(MIGRATE_LOCK_HOLDER_SQL, [MIGRATE_LOCK])) as { pid: number }[];
  return { holder: h ? `backend ${h.pid}` : null, ledger: `${l?.newest ?? "empty"} (${l?.n ?? 0} applied)` };
}

/**
 * A database instant at its full precision (SMD-3245, SMD-3379 PR 1c-4a): a
 * Date for display, and the epoch microseconds every bound is read and
 * compared in, which a Date's milliseconds would truncate — a read starting
 * up to 1 ms before the window another judged would see a write outside it.
 */
export type Moment = { at: Date; us: number };

/** Epoch microseconds as the database reads them back: ISO text with all six digits, exact where a Date is not. */
export function usText(us: number): string {
  const ms = Math.floor(us / 1000);
  return new Date(ms).toISOString().replace(/Z$/, `${String(us - ms * 1000).padStart(3, "0")}Z`);
}

/**
 * The newest live write after `after` — an instant in epoch microseconds, or
 * a number of seconds before now() — and the database's now(), each a Moment.
 * A live write is a thought_audit row whose actor_kind is not 'ingested'
 * (NULL counts as live) and that no server's background work wrote
 * (actor_context.background — the vector mender's, SMD-2889), as these
 * passes' own writes are not live; a search is none (SMD-3315). Bounded below,
 * so a brain whose newest audit rows are all sync writes is not read back to
 * its last live one.
 */
export async function newestLive(sql: SQL, after: { us: number } | { secondsAgo: number }): Promise<{ now: Moment; write: Moment | null }> {
  const since = "secondsAgo" in after ? sql`now() - make_interval(secs => ${after.secondsAgo})` : sql`${usText(after.us)}::timestamptz`;
  const [r] = await sql`
    SELECT w.now, (extract(epoch FROM w.now) * 1000000)::bigint::text AS now_us, w.write, (extract(epoch FROM w.write) * 1000000)::bigint::text AS write_us
      FROM (SELECT now() AS now,
                   (SELECT max(created_at) FROM thought_audit WHERE created_at > ${since} AND actor_kind IS DISTINCT FROM 'ingested'
                      AND (actor_context->>'background') IS NULL) AS write) w`;
  return { now: { at: new Date(r.now), us: Number(r.now_us) }, write: r.write ? { at: new Date(r.write), us: Number(r.write_us) } : null };
}

/**
 * Where a whole read of the work stood on the vectors come (SMD-3379 PR 1d):
 * a thought_audit row whose diff says embedding_present true — a vector
 * arriving for a row that had none, whoever wrote it (the vector mender, a
 * re-embed, an edit). `fromUs` is `slackS` before the database's now(), and
 * `seen` the rows already visible after it, which the read that follows saw.
 * A later row needs that read again: consolidation judges only a thought with
 * a vector (029's consolidation_pool), and its arrival queues no claim.
 * `atMs`, this process's clock as the read it marks ended — its caller sets
 * it — which VECTOR_FLOOR_S counts from. A row carries its transaction's
 * start: one begun more than the slack before the mark and committed after it
 * is not read — WAKE_SLACK_S's trade; the mender and reembed.ts commit each
 * row on its own — and waits for the rescan.
 */
export type VectorMark = { fromUs: number; seen: string[]; atMs: number };

/** The mark a whole read takes before it reads (PR 1d): a row committed after it is read again; one committed before, the read sees. */
export async function vectorMark(sql: SQL, slackS: number): Promise<VectorMark> {
  const [r] = await sql`
    SELECT ((extract(epoch FROM now()) - ${slackS}::float8) * 1000000)::bigint::text AS from_us,
           ARRAY(SELECT id::text FROM thought_audit WHERE created_at > now() - make_interval(secs => ${slackS}::float8)
                    AND action = 'update' AND diff->>'embedding_present' = 'true') AS seen`;
  return { fromUs: Number(r.from_us), seen: r.seen as string[], atMs: Date.now() };
}

/**
 * Whether a vector has come since `mark` was taken (PR 1d): one statement, two
 * range reads of thought_audit's created_at index — since the mark, and the
 * slack's rows for the next — an update's diff alone read. With none, the
 * mark moved on in the same snapshot — every vector visible after it was in
 * `seen` — so an idle poll reads the slack's rows, not every row since the last
 * whole read (review pass 1); `atMs`, the floor's, kept. The moved mark's
 * `seen` is empty past the first miss unless the floor is shorter than the
 * slack, as test-live's 4 s floor is (review pass 3).
 */
export async function vectorCome(sql: SQL, mark: VectorMark, slackS: number): Promise<{ came: boolean; mark: VectorMark }> {
  // The next mark's rows read only with none come: one come is read whole, which takes its own (review pass 3).
  const [r] = await sql`
    SELECT c.came, ((extract(epoch FROM now()) - ${slackS}::float8) * 1000000)::bigint::text AS from_us,
           CASE WHEN c.came THEN '{}'::text[] ELSE ARRAY(SELECT id::text FROM thought_audit WHERE created_at > now() - make_interval(secs => ${slackS}::float8)
                                                     AND action = 'update' AND diff->>'embedding_present' = 'true') END AS seen
      FROM (SELECT EXISTS (SELECT 1 FROM thought_audit WHERE created_at > ${usText(mark.fromUs)}::timestamptz
                             AND action = 'update' AND diff->>'embedding_present' = 'true' AND NOT (id::text = ANY(${sql.array(mark.seen, "TEXT")}::text[]))) AS came) c`;
  const came = r.came as boolean;
  return { came, mark: came ? mark : { fromUs: Math.max(mark.fromUs, Number(r.from_us)), seen: r.seen as string[], atMs: mark.atMs } };
}

/**
 * A claim follower's heartbeat key as pass-stamp.ts writes one (brain-info.ts's
 * alphabet): any other row under the prefix is not counted, and is never
 * pasted into the DELETE the refusal prints (review pass 1). Matched in the
 * query, as Postgres reads the same pattern, so no other row takes a place
 * under the read's bound (review pass 2).
 */
const FOLLOWER_KEY = new RegExp(`^heartbeat:(extract|consolidate|reembed):${NAME_CHARS}{1,120}$`);
/**
 * …and a re-tag follower's beside them, where the scheduler runs re-tag (SMD-2298 PR 4b-3): one by hand does not yield
 * to a live call either — held (key) too, which lifts at any idle poll, both then running (review pass 6); the hold's
 * own way out is a one-shot run, which writes no heartbeat. Where the scheduler runs no re-tag — --retag off, or a metadata model's name no row carries
 * (review pass 1: refused beside one, where preflight reads its row with no retagJob and starts it) — it is no follower
 * beside the scheduler but re-tag's runner, the pass a hand run's, and is not counted.
 */
const FOLLOWER_KEY_RETAG = new RegExp(`^heartbeat:(extract|consolidate|reembed|retag):${NAME_CHARS}{1,120}$`);
/** A follower run by hand — no compose service runs a re-embed or re-tag follower — whose stop ends its row at once. */
const HAND_KEY = /^heartbeat:(reembed|retag):/;

/** The claim followers stamping outside this scheduler, fresh as brain-info.ts reads a heartbeat: they do not yield to a live call. Newest first, so stale rows never hide a fresh one past the bound. A re-tag follower's counted only where the scheduler runs re-tag (`retag`, its RETAG_OK). */
async function followersOutside(sql: SQL, retag: boolean): Promise<string[]> {
  const rows = (await sql`
    SELECT key, value, extract(epoch FROM now() - updated_at)::float8 AS age_s FROM ob1_config
     WHERE key ~ ${(retag ? FOLLOWER_KEY_RETAG : FOLLOWER_KEY).source} ORDER BY updated_at DESC LIMIT 20`) as { key: string; value: string; age_s: number }[];
  return rows.filter((r) => {
    try {
      const v = JSON.parse(r.value) as { every_s?: number; ended?: boolean };
      return !v.ended && typeof v.every_s === "number" && Number(r.age_s) <= v.every_s * STALE_AFTER_INTERVALS;
    } catch { return false; }
  }).map((r) => r.key);
}

/** The `slept` mark heartbeat:sleep carries now, when of the shape: what a refusal's stamp keeps (review pass 4). */
async function lastSlept(sql: SQL): Promise<SleepMark | null> {
  const [r] = (await sql`SELECT value, updated_at FROM ob1_config WHERE key = 'heartbeat:sleep'`) as { value: string; updated_at: Date | string }[];
  if (!r) return null;
  try {
    const s = (JSON.parse(r.value) as { slept?: { from?: unknown; to?: unknown } }).slept;
    if (!(s && typeof s.from === "string" && (s.to === null || typeof s.to === "string"))) return null;
    // A period the last process never ended — killed mid-period, most likely
    // — ends at its row's last stamp, within a minute of the truth (it stamped
    // at least that often in one): a mark with no end reads "none yet" to
    // preflight's idle row (SMD-2752 PR 3, review pass 2).
    const { budget, limit } = s as { budget?: unknown; limit?: unknown };
    const stopped = s.to !== null && (budget === "clock" || budget === "statement") ? budget : undefined;
    // The bound within its kind's range, as brain-info.ts reads it.
    const inRange = Number.isSafeInteger(limit) && (limit as number) >= 0 && (limit as number) <= (stopped === "clock" ? MAX_BUDGET_MIN : MAX_STATEMENT_TIMEOUT_S);
    return { from: s.from, to: s.to ?? new Date(r.updated_at).toISOString(), ...(stopped ? { budget: stopped, ...(inRange ? { limit: limit as number } : {}) } : {}) };
  } catch {
    return null;
  }
}

/**
 * The line naming followers outside the scheduler: the dry run's, or a run's
 * refusal — at its start, or found later at a poll, idle or in a period (review
 * pass 1: a follower started beside it — a hand run, an old stack's container,
 * never the coordinator's — stamps only after its start probe, past the
 * start's check). The keys
 * are FOLLOWER_KEY's alphabet, so the DELETE it prints is safe to paste.
 */
function outsideLine(outside: string[], dryRun: boolean): string {
  // A re-embed follower is a hand run — no compose service runs one — whose stop ends its row at once (review pass 1);
  // and a re-tag follower, once the scheduler runs re-tag (SMD-2298 PR 4b-3).
  const hand = outside.filter((k) => HAND_KEY.test(k));
  const retags = hand.filter((k) => k.startsWith("heartbeat:retag:")).length;
  const scripts = retags === 0 ? "reembed.ts" : retags === hand.length ? "retag.ts" : "reembed.ts or retag.ts";
  const handFix = `a ${scripts} --follow run by hand: stop it (Ctrl-C, or its container) — its row ends as it stops — and start sleep again`;
  // Hand runs alone: the followers' remedy names containers that are not running (review pass 2).
  if (hand.length === outside.length) {
    // More than one in the plural (review pass 5).
    if (hand.length > 1) {
      const whoAll = retags === 0 ? "re-embed followers" : retags === hand.length ? "re-tag followers" : "re-embed and re-tag followers";
      const fixAll = `${scripts} --follow runs by hand: stop them (Ctrl-C, or their containers) — each row ends as its run stops — and start sleep again`;
      return `  ${dryRun ? `${whoAll} running outside sleep, which do not yield to a live call` : `refused: ${whoAll} are running outside sleep, and they do not yield to a live call`}: ${hand.join(", ")} — ${fixAll}`;
    }
    const who = retags === 0 ? "a re-embed follower" : "a re-tag follower";
    return `  ${dryRun ? `${who} running outside sleep, which does not yield to a live call` : `refused: ${who} is running outside sleep, and it does not yield to a live call`}: ${hand.join(", ")} — ${handFix}`;
  }
  const handWords = hand.length ? `. ${hand.join(", ")} is ${handFix}` : "";
  return `${outsideLineOf(outside, dryRun)}${handWords}`;
}
function outsideLineOf(outside: string[], dryRun: boolean): string {
  return `  ${dryRun ? "followers running outside sleep, which do not yield to a live call" : "refused: followers are running outside sleep, and they do not yield to a live call"}: ${outside.join(", ")} — a stack's from before the coordinator (SMD-3476), which never runs both, or a --follow run by hand. Sleep and the workers are alternatives: stop them (podman compose -f deploy/compose.yaml up -d --remove-orphans, with the -f files and -p the stack was started with, removes the old extract and consolidate; Ctrl-C a hand run), then delete their rows (DELETE FROM ob1_config WHERE key IN (${outside.map((k) => `'${k}'`).join(", ")})) so preflight does not ask for them back. A follower stopped cleanly marks its row ended at once; one killed past its grace leaves it fresh for up to three of its intervals`;
}

const ago = (now: Date, t: Date | null): string => (t ? `${Math.max(0, Math.round((now.getTime() - t.getTime()) / 1000))} s ago` : "none");

/**
 * The scheduler's line for a pass's start refusal that ends it — at the
 * check, a permanent one at a later period, or one at a pass's first start in
 * this process — with what to do beyond the pass's own words: those name the
 * cause, but the key's name a --switch-key this script does not take, and a
 * revoked key's no way back (review pass 6, an operator's walk through each
 * refusal).
 */
function refusedLine(pass: PassName, kind: StartRefusal | undefined, ends: string): string {
  // The other kinds' own words name their fix; preflight's row gives every
  // kind's (db/pass-remedies.mjs, SMD-2752).
  const remedy = kind === "key" || kind === "identity" ? `; ${startRefusalRemedy(kind)}` : "";
  return `  ${pass}'s start is refused${kind ? ` (${kind})` : ""} — ${ends}: fix what it names, then start the service again${remedy}`;
}

/**
 * The file a consolidation pass's verdicts go to under --dump-dir (SMD-3203): one per pass key, so a new judge or
 * decide version starts a file of its own, and each period's pass appends to it. Each run of characters outside
 * letters, digits, ".", "_" and "-" (the key's ":", "+" and "@", a model name's "/") becomes one "_", so two keys
 * differing only there share a file; each line names its key.
 */
export function passDumpFile(dir: string, key: string): string {
  return join(dir, `${key.replace(/[^A-Za-z0-9._-]+/g, "_")}.jsonl`);
}

/** Why --dump-dir cannot be used, or null: it must name a directory this process can write, checked before anything runs. */
export function dumpDirProblem(dir: string): string | null {
  if (dir.trim() === "") return "--dump-dir is blank: name a directory, or leave the flag out";
  try {
    if (!statSync(dir).isDirectory()) return `--dump-dir ${dir} is not a directory`;
    accessSync(dir, constants.W_OK);
    return null;
  } catch {
    return `--dump-dir ${dir} is not a directory this process can write`;
  }
}

/** The scheduler's numbers from its options, or the refusal of the first that breaks its flag's rule. */
function numbers(opts: SleepOptions): Numbers | string {
  const read = optionReader(FLAGS, HINTS);
  // A caller's options from before v2.0.0 (SMD-3379 PR 1c-4b): refused with what replaced them.
  for (const [k, words] of Object.entries(REMOVED_FLAGS)) if ((opts as Record<string, unknown>)[k] != null) return `${words}\n${flagList(FLAGS, HINTS)}`;
  const capture = read("--capture", opts.capture, DEFAULT_CAPTURE_S, { min: 1, max: 86_400 });
  if (typeof capture === "string") return capture;
  // At or above the stall floor: below it an abort is a short stop, and a stalled thought never stalls.
  const abortAfter = read("--abort-after", opts.abortAfter, DEFAULT_ABORT_AFTER_S, { min: STALL_FLOOR_MS / 1000, max: 86_400 });
  if (typeof abortAfter === "string") return abortAfter;
  const reembedShare = read("--reembed-share", opts.reembedShare, REEMBED_SHARE_S, { min: 0, max: 86_400 });
  if (typeof reembedShare === "string") return reembedShare;
  const rescan = read("--rescan", opts.rescan, DEFAULT_RESCAN_S, { min: 60, max: 86_400 });
  if (typeof rescan === "string") return rescan;
  const poll = read("--poll", opts.poll, DEFAULT_POLL_S, { min: 1, max: MAX_POLL_S });
  if (typeof poll === "string") return poll;
  const workers = read("--workers", opts.workers, 1, { min: 1, max: MAX_WORKERS });
  if (typeof workers === "string") return workers;
  const statementTimeout = read("--statement-timeout", opts.statementTimeout, DEFAULT_STATEMENT_TIMEOUT_S, { min: 0, max: MAX_STATEMENT_TIMEOUT_S });
  if (typeof statementTimeout === "string") return statementTimeout;
  const workMem = read("--work-mem", opts.workMem, DEFAULT_WORK_MEM_MB, { min: 1, max: MAX_MEM_MB });
  if (typeof workMem === "string") return workMem;
  const maintenanceWorkMem = read("--maintenance-work-mem", opts.maintenanceWorkMem, DEFAULT_MAINTENANCE_WORK_MEM_MB, { min: 1, max: MAX_MEM_MB });
  if (typeof maintenanceWorkMem === "string") return maintenanceWorkMem;
  return { capture, abortAfter, reembedShare, rescan, poll, workers, statementTimeout, workMem, maintenanceWorkMem };
}

/**
 * The scheduler, callable: the CLI's run, returning the code the CLI exits
 * with (the header's list). Nothing happens at import.
 */
export async function run(opts: SleepOptions): Promise<number> {
  const { out, err } = opts.writer ?? consoleWriter;
  const noUrl = opts.url == null || opts.url.trim() === "";
  const urlProblem = noUrl ? NO_DATABASE_URL : databaseUrlProblem(opts.url as string);
  if (urlProblem !== null) {
    err(urlProblem);
    return 2;
  }
  const settled = numbers(opts);
  if (typeof settled === "string") {
    err(settled);
    return 2;
  }
  const dumpProblem = opts.dumpDir === undefined ? null : dumpDirProblem(opts.dumpDir);
  if (dumpProblem !== null) {
    err(`${dumpProblem}\n${flagList(FLAGS, HINTS)}`);
    return 2;
  }
  // A caller's, not an operator's, so thrown: 0 would hand the passes no
  // --follow at all. The rule the flags' numbers keep (SMD-3048).
  const followProblem = opts.passFollowS === undefined ? null : numberProblem("passFollowS", opts.passFollowS, { min: 1 });
  if (followProblem !== null) throw new RangeError(followProblem);
  for (const [name, v] of [["pollMs", opts.pollMs], ["captureMs", opts.captureMs], ["rescanMs", opts.rescanMs], ["sweepLimit", opts.sweepLimit], ["reembedThoughtWaitMs", opts.reembedThoughtWaitMs], ["reembedThoughtPeriodMs", opts.reembedThoughtPeriodMs], ["reembedThoughtProbeMs", opts.reembedThoughtProbeMs], ["reembedThoughtBackoffMs", opts.reembedThoughtBackoffMs], ["reembedThoughtBackoffMaxMs", opts.reembedThoughtBackoffMaxMs]] as const) {
    const problem = v === undefined ? null : numberProblem(name, v, { min: 1 });
    if (problem !== null) throw new RangeError(problem);
  }
  // The tests' share in ms, 0 for none, as --reembed-share's seconds (SMD-4384 review pass 3).
  const shareProblem = opts.reembedShareMs === undefined ? null : numberProblem("reembedShareMs", opts.reembedShareMs, { min: 0 });
  if (shareProblem !== null) throw new RangeError(shareProblem);
  // N12's bound at or above the stall floor: below it an abort is a short stop, and a stalled thought never stalls (SMD-3379 PR 1c-3b).
  const abortProblem = opts.abortAfterMs === undefined ? null : numberProblem("abortAfterMs", opts.abortAfterMs, { min: opts.stallFloorMs ?? STALL_FLOOR_MS });
  if (abortProblem !== null) throw new RangeError(abortProblem);
  if (opts.signal?.aborted && !opts.dryRun) {
    err(STOPPED_EARLY);
    return 130;
  }
  const sql = opts.sql ?? openSql(opts.url as string, { max: 2, session: schedulerSession(settled) });
  try {
    // A migration seen ends the run with MIGRATION_EXIT (PR 1c-1).
    const seen = { migration: false };
    try {
      const code = await sleepWith(sql, opts.url as string, opts, settled, out, err, seen);
      // The watcher's stop returns 130, and a refusal under --follow that met
      // it is the next start's to check again; a one-shot that ended of
      // itself as the watcher acted keeps its code (review passes 2 and 3).
      return seen.migration && (code === 130 || (opts.follow === true && code === 2)) ? MIGRATION_EXIT : code;
    } catch (e) {
      // A throw on the way down from a migration seen is that end, said, not
      // a crash (review passes 1 and 3).
      if (seen.migration) {
        // Its own cancel of a read waiting on the migration is no news (review pass 5).
        if (!/due to user request/.test((e as Error).message)) err(`  after the migration seen: ${(e as Error).message}`);
        return MIGRATION_EXIT;
      }
      throw e;
    }
  } finally {
    if (opts.sql == null) await sql.close().catch(() => {});
  }
}

/** A pass the scheduler started: its run, its stop once the pass began, and the signal that stops it before. */
type Running = { name: PassName; done: Promise<number>; settled: boolean; code: number | null; stop: PassStop | null; abortInHand: InHandAbort | null; abort: AbortController; hushed: boolean; start: StartResult | null; timedOut: boolean };

async function sleepWith(sql: SQL, url: string, opts: SleepOptions, n: Numbers, out: Writer["out"], err: Writer["err"], seen: { migration: boolean }): Promise<number> {
  const { workers: WORKERS } = n;
  /** The poll in seconds: a test's milliseconds in place of the flag's whole seconds (SMD-3196). */
  const POLL = opts.pollMs !== undefined ? opts.pollMs / 1000 : n.poll;
  /**
   * The capture in seconds (SMD-3379 PR 1c-3b): the time after the newest
   * live write before a paused period goes on, and before an idle scheduler
   * with work begins one (PR 1c-4b).
   */
  const CAPTURE = opts.captureMs !== undefined ? opts.captureMs / 1000 : n.capture;
  /** How often the idle scheduler reads its work whole, in seconds (PR 1c-4b). */
  const RESCAN = opts.rescanMs !== undefined ? opts.rescanMs / 1000 : n.rescan;
  /** N12's bound (SMD-3379 PR 1c-3b). */
  const ABORT_AFTER_MS = opts.abortAfterMs ?? n.abortAfter * 1000;
  /** How long re-embed is left waiting on an outage that made a thought a suspect, a wait and a period's isolation, and how often it probes meanwhile (SMD-4254). */
  const REEMBED_THOUGHT_WAIT = opts.reembedThoughtWaitMs ?? REEMBED_THOUGHT_WAIT_MS;
  const REEMBED_THOUGHT_PERIOD = opts.reembedThoughtPeriodMs ?? REEMBED_THOUGHT_PERIOD_MS;
  const REEMBED_THOUGHT_PROBE = opts.reembedThoughtProbeMs ?? REEMBED_THOUGHT_PROBE_MS;
  /** Each turn's length, re-embed's alone and the claim passes', in ms; 0 for no share and no turns (SMD-4384). */
  const REEMBED_SHARE = opts.reembedShareMs ?? n.reembedShare * 1000;
  /**
   * The least a side runs its turn before it hands over caught up, in ms (SMD-4384 review pass 2, the maintainer's
   * choice): the followers' own poll for new work (--follow's interval), so a side that has pooled and worked what
   * there was hands over at its next pooling at the soonest, not every poll. Also how often the pools a turn's end
   * reads whole — scans — are read again.
   */
  const TURN_FLOOR = (opts.passFollowS ?? PASS_FOLLOW_S) * 1000;
  /** N12's caps a period's hour, by pass: consolidation's and the subject sweep's (SMD-3306 PR 6b-2). */
  const ABORT_CAPS: Partial<Record<PassName, number>> = { consolidate: opts.consolidateAborts ?? CONSOLIDATE_ABORTS, subjects: opts.subjectsAborts ?? SUBJECTS_ABORTS };
  /** Whether the subject sweep is one of the passes (SMD-3306 PR 6b-2): a test of the other three keeps it out. */
  const SUBJECTS = opts.subjects !== false;
  /** Whether re-tag is one of the passes (SMD-2298 PR 4b-3): --retag off keeps it out, the maintainer's opt-out, as a test of the others does. */
  const RETAG = opts.retag !== false;
  /** How far before a read the next reads back (WAKE_SLACK_S). */
  const WAKE_SLACK = opts.wakeSlackMs !== undefined ? opts.wakeSlackMs / 1000 : WAKE_SLACK_S;
  /** The least time between two whole reads a vector brings forward, in ms (PR 1d). */
  const VECTOR_FLOOR_MS = opts.vectorFloorMs ?? VECTOR_FLOOR_S * 1000;
  /**
   * The admit gate every pass of the current period waits at (SMD-3379 PR
   * 1c-3b, lease.ts' liveGate): closed by a live write, open again after
   * CAPTURE with no live write. One a period, so a pass of an earlier
   * period holds none.
   */
  let gate = liveGate();
  /**
   * The claim passes' second gate (SMD-4384 review pass 2): closed while re-embed has its turn mid-period, so they wait
   * between thoughts, windows and pairs as at a live write's pause — holding no claim between thoughts, their calls in
   * hand run out under a running pass's rules, consolidation joined and the subject sweep kept — where the first cut of
   * the turns ended the period, soft-stopping them with calls in hand. One a period, as `gate` is. Re-embed is not
   * held by it.
   */
  let turnGate = liveGate();
  /**
   * The judge model's passes' third gate (SMD-4495), consolidation's and a model subject sweep's: under YIELD_WHY's
   * rule, from the start of either in a period to its end, closed while an extraction call is asked for or running,
   * or ended under YIELD_GRACE ago. A stretch of extraction's calls closes it for YIELD_CAP at most, then opens it for a
   * turn of YIELD_GRACE before it closes again — a thought stalled on long calls, or captures extraction never catches
   * up with, holds neither pass for good, as --max-wait holds no call. One a period, as the others are; open, and
   * nothing watched, outside a yield.
   */
  let yieldGate = liveGate();
  /** The yield's unwatch and timers, while it lasts. */
  let yieldStop: (() => void) | null = null;
  /**
   * The yield begins, as consolidation or a model sweep starts in a period: the gate follows extraction's calls in this
   * process, the period's line said as it first closes. A stretch is extraction's calls with less than YIELD_GRACE
   * between them; one that reaches YIELD_CAP opens the gate for a turn of YIELD_GRACE, the passes waiting at it let
   * through, and closes it again while extraction's calls go on, its cap counted afresh (review pass 1: open until the
   * count reached 0, the gate stayed open for the rest of the period under two extraction workers, whose calls seldom
   * all end).
   */
  const startYield = () => {
    if (YIELD_WHY === null || yieldStop !== null) return;
    yieldStop = yieldTo(yieldGate, ["extract"], `  ${RETAG_OK ? "consolidation, a model subject sweep and re-tag" : "consolidation and a model subject sweep"} now yield to extraction's calls, for the rest of the period`);
  };
  /**
   * `g` follows `passes`' calls in this process, `line` said as it first closes: shut while any of them is asked for or
   * running, and YIELD_GRACE after the last ends; a stretch of their calls with less than YIELD_GRACE between them that
   * reaches YIELD_CAP opens it for a turn of YIELD_GRACE, and it closes again while their calls go on, its cap counted
   * afresh (SMD-4495's yield, and re-tag's wait on the judge model's calls, SMD-2298 PR 4b-3). Returns the unwatch, which
   * leaves `g` open.
   */
  const yieldTo = (g: ReturnType<typeof liveGate>, passes: readonly string[], line: string): (() => void) => {
    let grace: ReturnType<typeof setTimeout> | undefined;
    let cap: ReturnType<typeof setTimeout> | undefined;
    /** The waiting passes' turn past a cap, while it runs. */
    let turn: ReturnType<typeof setTimeout> | undefined;
    /** Each watched pass's calls in flight, as last told. */
    const told = new Map<string, number>();
    const inFlight = (): number => [...told.values()].reduce((a, b) => a + b, 0);
    let said = false;
    const hold = () => {
      g.close();
      cap = setTimeout(() => {
        g.open();
        turn = setTimeout(() => {
          turn = undefined;
          if (inFlight() > 0) hold();
        }, YIELD_GRACE);
      }, YIELD_CAP);
    };
    const unwatch = passes.map((pass) => watchPassCalls(pass, (calls) => {
      told.set(pass, calls);
      clearTimeout(grace);
      if (inFlight() > 0) {
        if (g.closed || turn !== undefined) return;
        if (!said) {
          said = true;
          out(line);
        }
        hold();
      } else if (g.closed) {
        grace = setTimeout(() => { clearTimeout(cap); g.open(); }, YIELD_GRACE);
      }
    }));
    return () => { for (const u of unwatch) u(); clearTimeout(grace); clearTimeout(cap); clearTimeout(turn); g.open(); };
  };
  /**
   * Re-tag's fourth gate (SMD-2298 PR 4b-3, the maintainer's choice of 2026-11-27, measured in test-live [38t]): where
   * the judge's model is not extraction's on one local model server (TWO_MODELS), re-tag, on extraction's model, waits
   * between calls while a judge call — consolidation's, or a model subject sweep's — is asked for or running, as the
   * judge's passes wait on extraction's: each turn between the two can load the other model. From re-tag's start in a
   * period to its end; open, and nothing watched, outside it.
   */
  let judgeGate = liveGate();
  let judgeStop: (() => void) | null = null;
  const startJudgeWait = () => {
    if (!TWO_MODELS || judgeStop !== null) return;
    judgeStop = yieldTo(judgeGate, ["consolidate", "subjects"], "  re-tag now waits on the judge model's calls, for the rest of the period");
  };
  /** The yield ends, and re-tag's wait on the judge's calls: their gates open, nothing watched. */
  const endYield = () => {
    yieldStop?.();
    yieldStop = null;
    judgeStop?.();
    judgeStop = null;
  };
  /**
   * The claim passes' admit: the live gate, then the turn gate, asked again while the live gate closed meanwhile.
   * Open, an ask settled at once, as liveGate's is, so `admitted` reads it open. `closedSince` either's: a closure of
   * either moves a thought's stall clock and has its claim read again.
   */
  const claimAdmit: Admit = Object.assign((signal: AbortSignal): Promise<void> => {
    if (!gate.closed && !turnGate.closed) return Promise.resolve();
    return (async () => {
      for (;;) {
        await gate.admit(signal);
        await turnGate.admit(signal);
        if (!gate.closed) return;
      }
    })();
  }, { closedSince: (t: number) => (gate.admit.closedSince?.(t) ?? false) || (turnGate.admit.closedSince?.(t) ?? false) });
  /**
   * The judge model's passes' admit, consolidation's and a model subject sweep's: the claim passes', then the yield
   * (SMD-4495), asked again while either closed meanwhile. A yield's closure has the claim in hand read again before
   * the next call, as a pause's does: two short reads a pair (review pass 1).
   */
  const judgeAdmit: Admit = Object.assign((signal: AbortSignal): Promise<void> => {
    if (!gate.closed && !turnGate.closed && !yieldGate.closed) return Promise.resolve();
    return (async () => {
      for (;;) {
        await claimAdmit(signal);
        await yieldGate.admit(signal);
        if (!gate.closed && !turnGate.closed) return;
      }
    })();
  }, { closedSince: (t: number) => (claimAdmit.closedSince?.(t) ?? false) || (yieldGate.admit.closedSince?.(t) ?? false) });
  /**
   * Re-tag's admit (SMD-2298 PR 4b-3): the judge's passes', so it yields to extraction as they do, then its wait on the
   * judge's calls where the two models share a local server, asked again while any closed meanwhile.
   */
  const retagAdmit: Admit = Object.assign((signal: AbortSignal): Promise<void> => {
    if (!gate.closed && !turnGate.closed && !yieldGate.closed && !judgeGate.closed) return Promise.resolve();
    return (async () => {
      for (;;) {
        await judgeAdmit(signal);
        await judgeGate.admit(signal);
        if (!gate.closed && !turnGate.closed && !yieldGate.closed) return;
      }
    })();
  }, { closedSince: (t: number) => (judgeAdmit.closedSince?.(t) ?? false) || (judgeGate.admit.closedSince?.(t) ?? false) });
  /** Each pass's session settings, named as the scheduler's own (SCHEDULER_TAG) (SMD-2679). */
  const SESSION: SessionSettings = { ...budgetSession(n), application_name: SCHEDULER_TAG };
  const FOLLOW = opts.follow === true;
  const env = opts.env ?? process.env;
  const cfg = resolveEmbedConfig(env as EmbedEnv);
  /** The judge's model not extraction's on one local model server, where each turn between the two can load the other (SMD-4495's first clause; re-tag's wait on the judge's calls, SMD-2298 PR 4b-3). */
  const TWO_MODELS = cfg.chat.local && cfg.judgeModel !== cfg.metadataModel;
  /**
   * Why consolidation and a model subject sweep yield to extraction from the start of either to the period's end, or
   * null where they do not (SMD-4495, the maintainer's rule; re-tag too, SMD-2298 PR 4b-3, on extraction's own model, so
   * that each of its calls takes no turn of extraction's): the judge's calls and extraction's go to one model server
   * (cfg.chat.base, both), and where the judge's model is not extraction's, each turn between them can make the server
   * load the other model — 141 loads in a stub run's 300 s of captures, 18 of 74 extracted by its end — or where
   * extraction's background share of its model is one slot, each judge call takes extraction's turn. Elsewhere the
   * judge runs beside extraction, as SMD-4468 made it. The two models only on a local chat endpoint (OB1_CHAT_LOCAL,
   * OB1_LLM_LOCAL): a hosted provider loads nothing in turn and shares no slot of the brain's (review pass 1).
   * Extraction's share as this brain counts it (OB1_BACKGROUND_SLOTS, OB1_MODEL_SLOTS): one the server's own setting
   * does not match, a host Ollama answering one call at a time while the brain counts four, is not seen.
   */
  const YIELD_WHY: string | null = TWO_MODELS
    ? `the judge's model, ${cfg.judgeModel}, is not extraction's, ${cfg.metadataModel}, on one local model server`
    : shareOf(slotsSettingFrom(env.OB1_BACKGROUND_SLOTS, env.OB1_MODEL_SLOTS), { type: "chat", model: cfg.metadataModel, base: cfg.chat.base, cls: "background", local: cfg.chat.local })?.limit === 1
      ? `extraction's background share of ${cfg.metadataModel} is one slot`
      : null;
  const YIELD_GRACE = opts.yieldGraceMs ?? YIELD_GRACE_MS;
  /** The longest one stretch of extraction's calls holds the yield's gate shut: --max-wait's, as the slots' order ages a call (SMD-4495). */
  const YIELD_CAP = opts.yieldCapMs ?? (opts.maxWait ?? DEFAULT_MAX_WAIT_S) * 1000;
  // Consolidation's key is decide mode's when OB1_CONSOLIDATE_DECIDER is set (SMD-3115), the judge's otherwise.
  /** The embedding model and width this stack is configured for, as reembed.ts reads them (config.mjs's embeddingContract). */
  const EMBED = embeddingContract(env);
  // The subject sweep's is its own run's, the judge model's question with OB1_SUBJECT_REASONING as it reads it (SMD-3306 PR 6b-2).
  // Re-tag's, the capture's tag extractor's recipe: the metadata model and this tree's tag prompt version (SMD-2298 PR 4b-3).
  const JOBS: Record<PassName, string> = {
    reembed: reembedKey(EMBED.model, EMBED.dim), extract: extractionKey(cfg.metadataModel), consolidate: consolidatePassKey(cfg), subjects: subjectPoolKey(true, subjectReasoningOn(cfg)),
    retag: retagKey(cfg.metadataModel, METADATA_PROMPT_VERSION),
  };
  /**
   * The subject sweep's two pools for this stack (SMD-3306 PR 6b-2): the judge model's, which the scheduler names when
   * none is, and the rules', which it follows when an operator names it — its sweep then asks no model, a brain whose
   * judge model is not measured on the question kept to the rules (the maintainer's choice, review pass 1).
   * JOBS.subjects is whichever the brain names, read with the sweep's hold.
   */
  const SUBJECTS_MODEL_POOL = JOBS.subjects;
  const SUBJECTS_RULES_POOL = subjectPoolKey(false, subjectReasoningOn(cfg));
  /**
   * Why this stack's embedding model and width form no re-embed key its row
   * carries, or null: such a key keeps re-embed out of sleep, said once. A
   * width that is no positive whole number crashed the first sleep (review
   * pass 2); a model name outside the readers' alphabet ran re-embed while
   * every reader of the row read none (SMD-3486).
   */
  const REEMBED_UNFIT = reembedKeyUnfit(EMBED.model, EMBED.dim);
  const REEMBED_OK = REEMBED_UNFIT === null;
  /** Its re-embed key on its heartbeat row, where it forms one (review pass 5). */
  const REEMBED_JOB = REEMBED_OK ? JOBS.reembed : undefined;
  /**
   * Why this stack's metadata model and tag prompt version form no re-tag key its row carries, or null (SMD-2298 PR
   * 4b-2's retagKeyUnfit): such a key keeps re-tag out of sleep, said once, as re-embed's does. RETAG_OK: re-tag runs —
   * not opted out, and its key fit; RETAG_JOB, its key on the row, which preflight reads as the scheduler taking re-tag.
   */
  const RETAG_UNFIT = retagKeyUnfit(cfg.metadataModel, METADATA_PROMPT_VERSION);
  const RETAG_OK = RETAG && RETAG_UNFIT === null;
  const RETAG_JOB = RETAG_OK ? JOBS.retag : undefined;
  /** --dump-dir: every consolidation verdict, appended to the pass key's own file (SMD-3203). */
  const DUMP = opts.dumpDir === undefined ? undefined : passDumpFile(opts.dumpDir, JOBS.consolidate);

  // The start's reads wait out a database not answering yet, as a period's
  // own do (reading, below): the compose service starts beside a Postgres that
  // may be restarting, and an exit here would spend one of its three restarts
  // (SMD-2678). A stop during the wait ends the run as a stop before it began.
  const startSaid = { down: false };
  /** The CLI passes no signal (its handlers come after these reads): a wait then ends only with the database. */
  const startWake = opts.signal ?? new AbortController().signal;
  const atStart = <T>(read: () => Promise<T>) => throughOutage(read, { wake: startWake, said: startSaid, out, err });
  // ── A migration in progress, waited out (SMD-3379 PR 1c-1) ───────────────
  // migrate.ts holds ob1:migrate while it writes (PR 1a): the start's reads
  // and the passes' starts below would meet a schema mid-change — a process
  // its supervisor restarted on a migration would read the old catalog — so
  // the scheduler waits until it is let go, before any of them, then takes
  // the ledger's newest name and count as what it watches each poll (the
  // watcher, below). A stop during the wait is a stop before the run began.
  // A dry run reads on.
  let ledgerAt = "";
  if (!opts.dryRun) {
    let saidWaiting = false;
    for (;;) {
      const state = await atStart(() => migrationState(sql));
      if (state === null || startWake.aborted) { err(STOPPED_EARLY); return 130; }
      if (state.holder === null) {
        ledgerAt = state.ledger;
        break;
      }
      if (!saidWaiting) out(`  migration: ${state.holder} holds ob1:migrate, applying migrations — the scheduler waits for it to finish before it starts`);
      saidWaiting = true;
      await sleepUnless(POLL * 1000, startWake);
    }
  }

  /** The database's clock as this run began: a claim older than it is no pass of this run's (poolOf's `mineSince`). */
  const startedAt = await atStart(async () => new Date((await sql`SELECT now() AS now`)[0].now));
  if (startedAt === null) { err(STOPPED_EARLY); return 130; }
  out(`  work:   a period begins once a pass has work — a claim pending or in hand, read each poll, or its pools read whole every ${RESCAN} s and once a vector comes — and no live write has landed for ${CAPTURE} s; a live write is one in thought_audit but sync's (actor_kind 'ingested') and the vector mender's (marked background), and a search is none`);
  out(`  pause:  in a period, a live write pauses the passes between thoughts, windows and pairs until ${CAPTURE} s with none, a call in hand past ${ABORT_AFTER_MS / 1000} s aborted meanwhile; the period ends once its pools drain`);
  if (REEMBED_OK) out(`  share:  ${REEMBED_SHARE > 0 ? `re-embed and the claim passes take turns in a period, ${REEMBED_SHARE / 1000} s each while the other has work — re-embed alone first, the claim passes waiting between thoughts in its turns, either side handing over sooner once caught up, after ${TURN_FLOOR / 1000} s; a pause and re-embed's isolation of an outage not counted` : "re-embed runs alone first in a period until its pool drains (--reembed-share 0)"}`);
  out(`  budget: ${budgetWords({ minutes: 0, statementTimeoutS: n.statementTimeout, workMemMb: n.workMem, maintenanceWorkMemMb: n.maintenanceWorkMem, stops: 0 })}${n.statementTimeout ? " — a statement past it holds its pass until a restart" : ""}`);
  if (opts.maxWait !== undefined) out(`  order:  among this process's calls waiting for a share of a model server's slots, consolidation's go first, and a call queued ${opts.maxWait} s goes first at the next turn, after older ones that go first; not a timeout`);
  if (YIELD_WHY !== null) out(`  yield:  ${YIELD_WHY}, so from the start of consolidation${RETAG_OK ? ", a model subject sweep or re-tag" : " or a model subject sweep"} in a period to its end, they wait between calls while an extraction call is asked for or running and for ${YIELD_GRACE / 1000} s after, ${YIELD_CAP / 1000} s at most in one stretch of extraction's calls (less than ${YIELD_GRACE / 1000} s apart), then go on for ${YIELD_GRACE / 1000} s before waiting again; a call already in hand runs on${opts.maxWait !== undefined ? ", and the order above ranks only calls queued" : ""}`);
  // Re-tag's wait on the judge's calls (SMD-2298 PR 4b-3), measured on test-live [38t]'s stub; and why it does not run.
  if (TWO_MODELS && RETAG_OK) out(`  retag:  the judge's model, ${cfg.judgeModel}, is not re-tag's, ${cfg.metadataModel}, on one local model server, so from re-tag's start in a period to its end it waits between calls while a judge call — consolidation's or a model subject sweep's — is asked for or running and for ${YIELD_GRACE / 1000} s after, ${YIELD_CAP / 1000} s at most in one stretch of them, then goes on for ${YIELD_GRACE / 1000} s before waiting again`);
  if (!RETAG) out("  retag:  off (--retag off, OB1_SLEEP_RETAG=off) — the periods re-tag nothing, and a re-tag follower run by hand is no follower beside the scheduler: re-tag is a hand run's (bun db/retag.ts)");
  // The name not printed, as re-embed's: what makes it unfit may be a character a log should not carry either.
  else if (RETAG_UNFIT !== null) err(`  re-tag: ${RETAG_UNFIT === "model" ? "OB1_METADATA_MODEL is no model name this scheduler's row can carry (ASCII letters, digits and . _ : @ / + -, the name and the prompt version at most 120 characters as <name>@p<version>)" : `this tree's tag prompt version (${METADATA_PROMPT_VERSION}) is no whole number below 10^9`} — re-tag does not run in sleep; run bun db/retag.ts by hand, without --follow, when it has work, as preflight's retag pass row says`);
  if (DUMP) out(`  dump:   each consolidation pass appends every verdict to ${DUMP}`);
  const outside = await atStart(() => followersOutside(sql, RETAG_OK));
  if (outside === null) { err(STOPPED_EARLY); return 130; }
  // Followers outside the scheduler do not yield to a live call, so a period
  // beside them would not pause for one: a run refuses (2) rather than start
  // one, and the dry run names them (SMD-2678). The workers and sleep passes
  // are alternatives, which the coordinator never runs together (SMD-3476).
  // A signal aborted during the start's reads — one that did not wait on an
  // outage, where the wait returns 130 itself — is a stop before the run
  // began, and wins over what the reads found, a follower included: 130 and
  // no row, one rule (review passes 2 and 4).
  if (opts.signal?.aborted && !opts.dryRun) {
    err(STOPPED_EARLY);
    return 130;
  }
  /**
   * A pass's lines, each tagged with its name, and its own words for a stop
   * the scheduler made it take left out once `hushed` says so.
   */
  const tagged = (name: PassName, hushed: () => boolean): Writer => {
    const tag = (line: string) => line.split("\n").map((l) => (l.trim() ? `  [${name}]${l}` : l)).join("\n");
    const say = (write: Writer["out"]) => (l: string) => { if (!(hushed() && PASS_STOP_LINE.test(l))) write(tag(l)); };
    return { out: say(out), err: say(err) };
  };
  /**
   * A refusal at the start, under --follow said on the row too, ended on a
   * failure, so preflight's `sleep` row names what keeps the service down
   * rather than reading it as never run, or as one to start again (review
   * pass 3). The row's last period is carried over, since a stamp writes the
   * whole value (review pass 4).
   */
  const endAtStart = async (refused?: StartRefusal): Promise<void> => {
    if (!FOLLOW) return;
    const once = passStamper({ sql, worker: "sleep", intervalS: POLL, minEveryS: opts.minStampEveryS, reembedJob: REEMBED_JOB, retagJob: RETAG_JOB, onError: (e) => err(`  heartbeat: could not stamp heartbeat:sleep (${e.message})`) });
    const last = await lastSlept(sql).catch(() => null);
    if (last) once.slept?.(last);
    // The start refusal that ended it, when a pass's start was the cause:
    // preflight's row names it and its remedy (SMD-2752).
    if (refused) once.refused?.(refused);
    await once.end("failed");
  };
  if (outside.length) {
    err(outsideLine(outside, opts.dryRun === true));
    if (!opts.dryRun) {
      await endAtStart();
      return 2;
    }
  }
  // Whether this role reads 093's kept windows (SMD-2694): consolidation joins
  // past a thought extraction holds only when it can tell one, and the row
  // names the held thoughts only then. Read once, as the query log's state is;
  // a brain before 093, or a role without the extraction group's grant on it,
  // joins once the backlog (backlogCut) is extracted, never past a stalled
  // thought, and is told so once.
  // With it, whether 101's `cuts` is there to read (SMD-3060) — probed as the
  // held read resolves the table, unqualified: another schema's first on the
  // path lacks it too (review pass 3; board-findings.ts's rule).
  const progressRead = await atStart(async () => (await sql`
    SELECT CASE WHEN to_regclass('public.extraction_progress') IS NULL THEN 'missing'
                WHEN has_table_privilege('public.extraction_progress', 'SELECT') THEN 'yes' ELSE 'denied' END AS s,
           EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('extraction_progress') AND attname = 'cuts' AND NOT attisdropped) AS cuts`)[0] as { s: "yes" | "missing" | "denied"; cuts: boolean });
  if (progressRead === null) { err(STOPPED_EARLY); return 130; }
  const progressState = progressRead.s;
  /** Whether the held thoughts carry the scheduler's cuts: none read on a brain before 101, until a restart after it. */
  const CUTS = progressRead.cuts;
  /** The windowing extraction runs under, which a kept row must match to speak for the thought: set only when the rows are readable. */
  const SIG = progressState === "yes" ? JSON.stringify(windowingFor(cfg)) : undefined;
  if (progressState !== "yes") err(`  extraction_progress: ${progressState === "missing" ? "no such table (migration 093 not applied)" : "this role cannot read it (the extraction group's grant)"} — consolidation joins only once the thoughts captured before the period began are extracted, never past a stalled one, and a thought its stops hold back goes unnamed; a running scheduler takes it up once restarted`);
  // The re-derive sweep's function (063) and this role's EXECUTE on it, read
  // once as the rest are (SMD-2679): without either the periods sweep nothing,
  // said once.
  const sweepRead = await atStart(async () => (await sql`
    SELECT CASE WHEN to_regprocedure('rebuild_derived(uuid, text, boolean, text[], boolean, boolean)') IS NULL THEN 'missing'
                WHEN has_function_privilege('rebuild_derived(uuid, text, boolean, text[], boolean, boolean)', 'EXECUTE') THEN 'yes' ELSE 'denied' END AS s`)[0].s as "yes" | "missing" | "denied");
  if (sweepRead === null) { err(STOPPED_EARLY); return 130; }
  /** Whether each period runs the re-derive sweep: off for this process once a call is refused its privilege. */
  let sweeps = sweepRead === "yes";
  // The priority review's scan (142, SMD-3671) and what it takes: EXECUTE on
  // it and the priority group's write on its findings, read once as the
  // sweep's is. Without them the periods review nothing, said once.
  const reviewRead = await atStart(async () => (await sql`
    SELECT CASE WHEN to_regprocedure('ob1_priority_review(integer, timestamp with time zone)') IS NULL THEN 'missing'
                WHEN has_function_privilege('ob1_priority_review(integer, timestamp with time zone)', 'EXECUTE')
                 AND has_table_privilege('priority_findings', 'SELECT') AND has_table_privilege('priority_findings', 'INSERT')
                 AND has_table_privilege('priority_findings', 'UPDATE') AND has_table_privilege('priority_findings', 'DELETE')
                 AND has_table_privilege('priority_assertions', 'SELECT')
                 -- Every table the scan reads (review pass 4: an entity's mentions are the extraction group's).
                 AND has_table_privilege('thought_audit', 'SELECT') AND has_table_privilege('thought_entities', 'SELECT')
                 AND has_table_privilege('thought_facets', 'SELECT') AND has_table_privilege('open_items', 'SELECT')
                 AND has_table_privilege('ob1_ticket_head', 'SELECT')
                 -- And what effective_priority and the pool read inside it (review pass 6).
                 AND has_table_privilege('priority_weight_settings', 'SELECT') AND has_table_privilege('thought_sources', 'SELECT')
                 AND has_table_privilege('thoughts', 'SELECT')
                 -- The scan's working tables are temporary (review pass 3).
                 AND has_database_privilege(current_database(), 'TEMP') THEN 'yes' ELSE 'denied' END AS s`)[0].s as "yes" | "missing" | "denied");
  if (reviewRead === null) { err(STOPPED_EARLY); return 130; }
  if (!sweeps) err(`  re-derive: ${sweepRead === "missing" ? "rebuild_derived is not on this brain (migration 063 not applied)" : "this role cannot execute rebuild_derived (GRANT EXECUTE ON FUNCTION rebuild_derived(uuid, text, boolean, text[], boolean, boolean) TO the role, as the owner)"} — the periods sweep no orphaned lineage row; a running scheduler takes it up once restarted`);
  /** Whether the periods run the priority review: off for this process once a call is refused its privilege. */
  // A dry run writes nothing, so it reviews nothing, and says nothing of it (review pass 2: it said the role lacked grants).
  let reviews = reviewRead === "yes" && !opts.dryRun;
  if (reviewRead !== "yes" && !opts.dryRun) err(`  priority review: ${reviewRead === "missing" ? "ob1_priority_review is not on this brain (migration 142 not applied)" : "this role lacks what it takes (EXECUTE on ob1_priority_review, the priority group's grant on priority_findings, SELECT on thought_audit, thought_entities, thought_facets, open_items, ob1_ticket_head, priority_weight_settings, thought_sources and thoughts, TEMP on the database)"} — the periods propose no priority finding; a running scheduler takes it up once restarted`);
  // The window pass's function (179, SMD-2011) and what it takes, read once as the sweep's is: EXECUTE on it, the
  // queue's rows, and the write it makes (an update event appended and projected). Without them the polls close no
  // window, said once.
  const windowRead = await atStart(async () => (await sql`
    SELECT CASE WHEN to_regprocedure('ob1_close_windows(integer)') IS NULL THEN 'missing'
                WHEN has_function_privilege('ob1_close_windows(integer)', 'EXECUTE')
                 AND has_table_privilege('ob1_window_queue', 'SELECT') AND has_table_privilege('ob1_window_queue', 'INSERT')
                 AND has_table_privilege('ob1_window_queue', 'UPDATE') AND has_table_privilege('ob1_window_queue', 'DELETE')
                 AND has_table_privilege('thoughts', 'UPDATE')
                 AND has_table_privilege('thought_audit', 'INSERT') THEN 'yes' ELSE 'denied' END AS s`)[0].s as "yes" | "missing" | "denied");
  if (windowRead === null) { err(STOPPED_EARLY); return 130; }
  /** Whether the polls run the window pass: off for this process once a call is refused its privilege. A dry run writes nothing. */
  let windows = windowRead === "yes" && !opts.dryRun;
  if (windowRead === "denied" && !opts.dryRun) err("  window pass: this role lacks what it takes (EXECUTE on ob1_close_windows, the worker group's SELECT, INSERT, UPDATE and DELETE on ob1_window_queue, the capture group's UPDATE on thoughts and INSERT on thought_audit; sleep's other steps want every group: cd db && bun migrate.ts --grant <role>) — no supersession closes a window; a running scheduler takes it up once restarted");
  /** When the window pass last failed, so a failing call is tried again only after WINDOW_RETRY_MS (0: never failed). */
  let windowFailedAt = 0;
  /**
   * The window pass (SMD-2011): ob1_close_windows() over what the queue holds, at each idle poll and at a period's
   * start, up to WINDOW_ROUNDS calls of WINDOW_LIMIT rows — a pointer set, moved or cleared closes or reopens the
   * older thought's valid_until here, as an update event of its own. No model, no work claim; its events are marked
   * background (actor_context.background), so they pause nothing, and carry no key's name (the pass is no key's).
   * One statement a call on a connection of its own, held to a minute and its locks to half of one; the function
   * waits on no thought's row (SKIP LOCKED), only on 068's buckets. A courtesy, as the re-derive sweep is: a failure
   * is said and tried again after WINDOW_RETRY_MS; a call refused its privilege (42501) or a function gone (42883)
   * ends the pass for this process. It speaks only when it moved a window. An empty queue is read on the scheduler's
   * own pool first, so an idle poll opens nothing.
   */
  const windowPass = async (): Promise<void> => {
    if (!windows || stopping || (windowFailedAt && Date.now() - windowFailedAt < WINDOW_RETRY_MS)) return;
    // An empty queue — most polls — costs one read on the scheduler's own pool, not a connection and a write
    // transaction (review pass 1). A read that fails goes on to the call, which says why.
    const pending = await sql`SELECT EXISTS (SELECT 1 FROM ob1_window_queue) AS p`.then((r) => Boolean((r as { p: boolean }[])[0]?.p), () => true);
    if (!pending) return;
    const client = openSql(url, { max: 1, session: { ...SESSION, statement_timeout: "60s", lock_timeout: "30s" } });
    const actor = JSON.stringify({ via: "db/sleep.ts", background: "windows" });
    const sum = { closed: 0, reopened: 0, moved: 0, held: 0, queued: 0 };
    try {
      for (let round = 0; round < WINDOW_ROUNDS && !stopping && !onStop.signal.aborted; round++) {
        const [row] = await client.begin(async (tx) => {
          await tx`SELECT set_config('ob1.actor', ${actor}, true)`;
          return tx`SELECT ob1_close_windows(${WINDOW_LIMIT}::int) AS r`;
        });
        const r = row.r as { taken: number; closed: number; reopened: number; moved: number; held: number; queued: number };
        sum.closed += r.closed; sum.reopened += r.reopened; sum.moved += r.moved; sum.held += r.held; sum.queued = r.queued;
        if (r.taken < WINDOW_LIMIT || r.queued === 0) break;
      }
      windowFailedAt = 0;
      if (sum.closed + sum.reopened + sum.moved > 0) {
        out(`  [windows] ${sum.closed} closed, ${sum.reopened} reopened, ${sum.moved} moved${sum.held ? `; ${sum.held} held by a writer, queued again` : ""}; ${sum.queued} queued`);
      }
    } catch (e) {
      const code = (e as { errno?: string }).errno;
      if (code === "42501" || code === "42883") {
        windows = false;
        err(`  window pass: ${(e as Error).message} — the window pass stops for this process${code === "42501" ? "; grant the role every group, as sleep's other steps want (cd db && bun migrate.ts --grant <role>), and restart the scheduler" : ""}`);
      } else {
        windowFailedAt = Date.now();
        err(`  window pass: ${(e as Error).message} — tried again in ${WINDOW_RETRY_MS / 60_000} minutes`);
      }
    } finally {
      await client.close().catch(() => {});
    }
  };
  /** When the priority review last ran, or is next due after a failure (0: due now). */
  let reviewedAt = 0;
  const REVIEW_EVERY_MS = opts.priorityReviewEveryMs ?? PRIORITY_REVIEW_EVERY_MS;
  /**
   * The priority review (SMD-3671): ob1_priority_review()'s scan, at an idle poll and at a period's start, at most once
   * every REVIEW_EVERY_MS and first at the process's first poll — an idle brain's priorities are the ones that go stale,
   * so the review waits on no work (review pass 1). A stop cancels it on the server (review pass 2). One statement on a connection of its own, held to a minute and its locks waited half of one: it proposes
   * findings and changes no priority, so nothing waits on it long. A courtesy, as the re-derive sweep is: a failure is
   * said and tried again after PRIORITY_REVIEW_RETRY_MS; a call refused its privilege (42501) or a function gone (42883)
   * ends the reviews for this process.
   */
  const priorityReview = async (): Promise<void> => {
    if (!reviews || stopping || Date.now() - reviewedAt < REVIEW_EVERY_MS) return;
    const client = openSql(url, { max: 1, session: { ...SESSION, statement_timeout: "60s", lock_timeout: "30s" } });
    try {
      // A stop cancels the scan on the server, as the sweep's grace does, rather than waiting out its minute (review
      // pass 2): its backend read first, on its one connection.
      const pid = Number((await client`SELECT pg_backend_pid() AS pid`)[0].pid);
      // A stop while the backend was read starts no scan: a cancel sent before it began would reach an idle backend
      // and cancel nothing (review pass 4).
      if (stopping || onStop.signal.aborted) return;
      const scan = client`SELECT ob1_priority_review() AS r`.then((rows) => ({ rows }), (e: unknown) => ({ e: e as Error }));
      let onAbort = (): void => {};
      const stopped = new Promise<"stop">((res) => {
        onAbort = () => res("stop");
        if (onStop.signal.aborted) res("stop");
        else onStop.signal.addEventListener("abort", onAbort, { once: true });
      });
      const won = await Promise.race([scan, stopped]).finally(() => onStop.signal.removeEventListener("abort", onAbort));
      if (won === "stop") {
        // Cancelled on a connection of the scheduler's own, as the sweep's killer is: a caller's client may lack the
        // right to signal it (review pass 3).
        const killer = openSql(url, { max: 1 });
        await killer`SELECT pg_cancel_backend(${pid})`.catch(() => {});
        await killer.close().catch(() => {});
        await scan;
        return;
      }
      if ("e" in won) throw won.e;
      const r = won.rows[0].r as { found: number; refreshed: number; moot: number; suppressed: number; pending: number };
      reviewedAt = Date.now();
      out(`  [priority review] ${r.found} found, ${r.refreshed} still standing, ${r.moot} moot, ${r.suppressed} held back by a decision; ${r.pending} pending`);
    } catch (e) {
      const code = (e as { errno?: string }).errno;
      if (code === "42501" || code === "42883") {
        reviews = false;
        err(`  priority review: ${(e as Error).message} — the reviews stop for this process`);
      } else if (statementTimedOut(e)) {
        // Past its minute: tried again at the next interval, not every ten minutes (review pass 2: a brain whose scan
        // always runs long would spend a minute of the database's time every ten, and write nothing).
        reviewedAt = Date.now();
        err(`  priority review: the scan ran past its minute and was cancelled — tried again in ${REVIEW_EVERY_MS / 3_600_000} hours`);
      } else {
        reviewedAt = Date.now() - REVIEW_EVERY_MS + PRIORITY_REVIEW_RETRY_MS;
        err(`  priority review: ${(e as Error).message} — tried again in ${PRIORITY_REVIEW_RETRY_MS / 60_000} minutes`);
      }
    } finally {
      await client.close().catch(() => {});
    }
  };

  /** The embedding model the brain records ("" for none): re-embed never switches it, and a record unlike EMBED's sets the pass aside. */
  const recordedModel = async (): Promise<string> => ((await sql`SELECT value FROM ob1_config WHERE key = 'embedding_model'`)[0]?.value as string | undefined) ?? "";
  /** Whether a record sets re-embed aside: one there, and unlike this stack's model (none is recorded by the pass's first pool). */
  const switched = (recorded: string): boolean => recorded !== "" && recorded !== EMBED.model;
  const asideLine = (recorded: string): string =>
    `  re-embed set aside: the brain records ${recorded}, this stack is configured for ${EMBED.model} — to keep ${EMBED.model}, run OB1_EMBEDDING_MODEL=${shellWord(EMBED.model)} bun db/reembed.ts --switch-model (the record is read again each poll); to keep ${recorded}, set OB1_EMBEDDING_MODEL=${shellWord(recorded)} (and OB1_EMBEDDING_DIM to its width) in deploy/.env and recreate api and sleep (this scheduler reads its environment once at its start). The other passes run on`;
  /**
   * Re-embed set aside for a model switch it will not make (SMD-2679 PR 4b,
   * the maintainer's choice): the model the brain records while it differs
   * from this stack's, or null while re-embed runs. Set at a period's start,
   * or by the pass refusing `model-switch`; read again at each poll while
   * set, so a record put right — a --switch-model run by hand, which pauses
   * nothing — clears it within the period, and the next period re-embeds.
   */
  let reembedAside: { recorded: string } | null = null;
  /**
   * Re-embed set down for this period (review pass 1, the maintainer's
   * choice): refused at its start or mid-pass, its provider not answering —
   * past REEMBED_THOUGHT_WAIT_MS a wait or REEMBED_THOUGHT_PERIOD_MS of
   * isolation a period for an outage that made a thought a suspect, or at
   * once while the back-off runs (SMD-4254) — said, on the
   * row, the claim passes running on; the next period with work
   * tries it again, or for an outage, not backing off, the claim passes' whole
   * turn's end (SMD-4384). Cleared as each period begins, or as that turn's end
   * tries it again — but a statement past its timeout holds it until a restart
   * (N9).
   */
  let reembedDown: ReembedDown | null = null;
  /** Re-embed's back-off from waiting out outages that made a thought a suspect, for the scheduler's life (SMD-4254, review pass 2), by time on the scheduler's clock (review pass 3): ThoughtWaitBackoff. */
  const reembedBackoff = new ThoughtWaitBackoff(opts.reembedThoughtBackoffMs, opts.reembedThoughtBackoffMaxMs);
  /** Whether the period in hand set re-embed down at once, backed off: the row's `skipped`, so preflight says "this period" only of one that was (review pass 3). */
  let reembedSkipped = false;
  /**
   * The database's clock at the period's last live read, and the scheduler's then (SMD-4254, review pass 2): an
   * instant of the scheduler's taken onto the database's clock, as the row's other times are (`paused.since`, `slept`),
   * so preflight's reading of the mark against the row's stamp holds when the two clocks differ.
   */
  let dbClock: { db: number; at: number } | null = null;
  const onDbClock = (at: number): string => new Date(dbClock === null ? at : dbClock.db + (at - dbClock.at)).toISOString();
  /** The back-off's mark on the row (brain-info.ts's ReembedBackoff): its end on the database's clock, the back-off the next try's limit begins, and whether this period was set down at once. */
  /** A span on the row in whole seconds, at least 1: the back-off's and the left wait's marks. */
  const rowS = (ms: number): number => Math.max(1, Math.round(ms / 1000));
  const backoffMark = (): ReembedBackoff | null => {
    const st = reembedBackoff.state();
    return st === null ? null : { until: onDbClock(st.until), nextS: rowS(st.nextMs), skipped: reembedSkipped };
  };
  /** Re-embed set down or aside at any point of this period: its pool left, so a one-shot run exits 1 (review pass 3: one taken up mid-sleep exited 0). */
  let reembedLeft = false;
  /** Re-embed gave way at its share in this period and no read since found its pool drained: its pool left, so a one-shot run exits 1 (SMD-4384). */
  let shareLeft = false;
  const asideWord = (): SleepAside | null =>
    reembedAside ? { reembed: { kind: "model-switch", recorded: reembedAside.recorded, configured: EMBED.model } } : reembedDown ? { reembed: { kind: reembedDown } } : null;
  /**
   * A claim pass whose start refusal --follow retries, held until its retry
   * wait ends (SMD-3379 PR 1c-4a): `until` the database's clock then; the next
   * period retries it. A stop during the wait leaves it on the ended row.
   */
  let retryHold: SleepHold | null = null;
  /**
   * The passes a statement past its timeout holds until a restart (N9,
   * SMD-3379 PR 1c-4b): left out of every work check, the scan that timed
   * out not run again, on the row as `statement` holds with no time — a
   * changed OB1_SLEEP_STATEMENT_TIMEOUT needs a recreate, which is one.
   */
  const statementHeld = new Set<PassName>();
  /**
   * The subject sweep held, read from the brain (SMD-3306 PR 6b-2): `key` while ob1_config names a subject pool that is
   * neither of this stack's two (SUBJECTS_MODEL_POOL, SUBJECTS_RULES_POOL) — a rule's, the question's or
   * OB1_SUBJECT_REASONING's change since it was named — for the scheduler names a pool when none is and never switches
   * one, a --switch-key run by hand's to do (the maintainer's choice); `judge` while a garbage-judge alarm's trip holds
   * the scheduler's runs of this stack's judge model (judgeHeld), until a hand run lifts it, the rules' pool asking no
   * model. Read before the start's check, at each idle poll, each period's start and as the sweep ends; null while
   * neither stands.
   */
  let subjectsHeld: "key" | "judge" | null = null;
  /** The pool ob1_config named at that read, for the key hold's words. */
  let subjectsNamed: string | null = null;
  /**
   * The subject sweep set down for this period (SMD-3306 PR 6b-2, the maintainer's choice: a refusal sets the sweep
   * down alone, the others running on, as re-embed's set-down does): its start refused, at the scheduler's check or a
   * period's, by its kind; any other end of its own `failed`, its lines saying why — the provider's refusal of the
   * question, a grant refused, the pool's name blanked under the judge model's pool, the database lost (review pass 1,
   * cold read: read as the provider's alone). Re-armed at the next period's start or a later rescan, as re-embed's
   * set-down is.
   */
  let subjectsDown: SleepHoldWhy | null = null;
  /** The subject sweep held or set down in this period, or idle in a one-shot run: its pool left, so a one-shot run exits 1, said with why. */
  let subjectsLeft = false;
  let subjectsLeftWhy = "";
  /**
   * The period's bound on the subject sweep's claims (SMD-3306 PR 6b-2, the maintainer's choice): the period's start,
   * on the database's clock, plus SET_BACK_AHEAD_MS, so each thought set back before the period is asked once in it and
   * one set back in it waits for the next; the drain reads the sweep's pool by it. Set as each period begins.
   */
  let subjectsBound: string | null = null;
  /**
   * The pool the period's sweep was started under, null until it starts: once a period, never stopped in it; another
   * of this stack's pools named under it, an operator's switch, starts it again under that one.
   */
  let sweepJob: string | null = null;
  /** Whether the subject sweep may run: one of the passes, and neither held, set down nor held by a statement (N9). */
  const subjectsRuns = (): boolean => SUBJECTS && subjectsHeld === null && subjectsDown === null && !statementHeld.has("subjects");
  /**
   * The subject pool's name and its pooling's mark, and the sweep's hold and pool they and the judge's window make: one
   * read (SMD-3306 PR 6b-2). `rules` while the rules' pool is named, which the scheduler follows.
   */
  const subjectsHoldNow = async (): Promise<{ held: "key" | "judge" | null; named: string | null; filled: string | null; rules: boolean }> => {
    const rows = (await sql`SELECT key, value FROM ob1_config WHERE key IN ('subject_pool_key', 'subject_pool_filled', ${JUDGE_WINDOW_KEY})`) as { key: string; value: string | null }[];
    // Blank is none, as the sweep reads its name.
    const value = (key: string): string | null => rows.find((r) => r.key === key)?.value || null;
    const named = value("subject_pool_key");
    const rules = named === SUBJECTS_RULES_POOL;
    const held = named !== null && named !== SUBJECTS_MODEL_POOL && !rules ? "key"
      : !rules && judgeHeld(readJudgeWindow(value(JUDGE_WINDOW_KEY), SUBJECTS_MODEL_POOL), cfg.judgeModel) ? "judge" : null;
    return { held, named, filled: value("subject_pool_filled"), rules };
  };
  /**
   * A hand run of the sweep in the stack, as the coordinator runs it — its settings, network and version, deploy/.env
   * read afresh (SMD-3306 PR 6b-1's review passes 2 and 3) — which lifts a judge hold or switches the pool.
   */
  const handSweep = (flags: string): string => `podman compose -f deploy/compose.yaml run --rm --no-deps coordinator db/coordinator.ts run extract --subjects ${flags}, with the -f files and -p the stack was started with (docker compose alike; up -d coordinator first after a change to deploy/.env)`;
  /**
   * The key hold in words: both pools, and the ways out — the judge model's pool by hand, which pools again every
   * thought whose subject is not current under it, counted first by its dry run; the rules' pool, which the scheduler
   * follows, to keep the judge model out (review pass 1, walkthrough); and, where only the reasoning tells the named
   * pool from this stack's, OB1_SUBJECT_REASONING set back as it was asked.
   */
  const subjectsKeyLine = (named: string): string => {
    const shown = cleanForDisplay(named);
    const back = named === subjectPoolKey(true, !subjectReasoningOn(cfg))
      ? `; or, to keep ${shown}, set OB1_SUBJECT_REASONING=${subjectReasoningOn(cfg) ? "off" : "on"} in deploy/.env and recreate the coordinator (up -d coordinator)`
      : "";
    return `  the subject sweep held (key): ob1_config names subject pool ${shown}, and this stack's are ${SUBJECTS_MODEL_POOL}, the judge model's, and ${SUBJECTS_RULES_POOL}, the rules' — the scheduler names a pool when none is, and never switches one. To sweep under ${SUBJECTS_MODEL_POOL}, run ${handSweep("--switch-key --limit 1")}, the scheduler's runs taking the rest: it pools again every thought whose subject is not current under it — those keyed by no rule among them${subjectReasoningOn(cfg) ? ", and those found with the reasoning off" : ""} — which ${handSweep("--switch-key --dry-run")} counts first; to keep the judge model out, name the rules' pool, which the scheduler follows, asking no model: ${handSweep("rules --switch-key --limit 1")}${back}. Read again at each idle poll and each period's start; the other passes run on`;
  };
  const subjectsJudgeLine = (): string =>
    `  the subject sweep held (judge): the garbage-judge alarm's trip holds the scheduler's runs of ${cleanForDisplay(cfg.judgeModel)} — check OB1_JUDGE_MODEL, the chat endpoint and OB1_SUBJECT_REASONING; once the model is right, ${handSweep("--judge-checked --limit 1")} lifts the hold. Read again at each idle poll and each period's start; the other passes run on`;
  /**
   * The subject sweep's hold as just read: said when it changes — held, or lifted, the next period with work sweeping —
   * and its pool left while it stands; and the pool it follows, the rules' or the judge model's, said when that changes
   * (SMD-3306 PR 6b-2). True when either changed, for the row's next write (sayAside).
   */
  const noteSubjectsHold = (now: { held: "key" | "judge" | null; named: string | null; rules: boolean }): boolean => {
    const job = now.rules ? SUBJECTS_RULES_POOL : SUBJECTS_MODEL_POOL;
    const followed = job !== JOBS.subjects;
    JOBS.subjects = job;
    if (followed) {
      out(now.rules
        ? `  the subject sweep follows the rules' pool ${job}, which ob1_config names: it asks no model, the rules keying what they can`
        : `  the subject sweep follows the judge model's pool ${job}${now.named === null ? ", which its next run names" : ", which ob1_config names"}`);
    }
    const changed = now.held !== subjectsHeld || (now.held === "key" && now.named !== subjectsNamed);
    if (changed && now.held === "key") err(subjectsKeyLine(now.named as string));
    else if (changed && now.held === "judge") err(subjectsJudgeLine());
    else if (changed) {
      const why = subjectsHeld === "key"
        ? now.named === null ? `ob1_config names no subject pool now, and the sweep names ${JOBS.subjects}` : `ob1_config names ${JOBS.subjects}, this stack's`
        : `the garbage-judge alarm no longer holds the scheduler's runs of ${cleanForDisplay(cfg.judgeModel)}`;
      out(`  the subject sweep's hold (${subjectsHeld}) is lifted: ${why} — the next period with work sweeps`);
    }
    subjectsHeld = now.held;
    subjectsNamed = now.named;
    if (now.held !== null) {
      subjectsLeft = true;
      subjectsLeftWhy = `the subject sweep is held (${now.held})`;
    }
    return changed || followed;
  };
  /**
   * A start refusal's kind as the sweep's set-down carries it on the row: `failed` for one it does not, and for `key`,
   * which the hold read just made says is no hold — another pool named holds the sweep, not sets it down, and the row's
   * `key` would give the hold's fix (review pass 2, cold read).
   */
  const downKind = (kind: StartRefusal | undefined): SleepHoldWhy =>
    (kind !== undefined && kind !== "key" && (SLEEP_HOLD_WHY as readonly string[]).includes(kind) ? (kind as SleepHoldWhy) : "failed");
  /**
   * The subject sweep set down, in words: its own lines name the cause; this says what the scheduler does about it
   * (SMD-3306 PR 6b-2), and that a setting mended in deploy/.env reaches it once the coordinator is recreated (review
   * pass 1, walkthrough). `when`: " for this period", or nothing at the start's check.
   */
  const subjectsDownLine = (kind: SleepHoldWhy, when: string): string => {
    const cause = kind === "failed" ? "it ended by itself, its lines above saying why"
      : `its start is refused, its lines above naming the cause${kind === "identity" ? `; ${startRefusalRemedy(kind)}` : ""}`;
    subjectsLeftWhy = `the subject sweep was set down (${kind})`;
    return `  the subject sweep set down${when} (${kind}) — ${cause}, a setting mended in deploy/.env reaching it once the coordinator is recreated (up -d coordinator); the other passes run on, and the next period — begun by other work, or a later rescan of its pools — tries it again`;
  };
  /**
   * Re-tag held, read from the brain (SMD-2298 PR 4b-3, the subject sweep's rule): `key` while ob1_config.retag_key
   * names a key that is not this stack's (JOBS.retag) — another metadata model's, or another tag prompt version's — for
   * the scheduler records the key when none is, as a first run does, and never switches one: re-tagging the corpus under
   * another model is a --switch-key run by hand's to decide (db/retag.ts, PR 3b). Read before the start's check, at each
   * idle poll, each period's start and as re-tag ends; null while it does not stand. Blank is none, as retag.ts reads it.
   */
  let retagHeld: "key" | null = null;
  /** The key ob1_config recorded at that read, null for none: for the hold's words, and the first period's. */
  let retagNamed: string | null = null;
  /**
   * Re-tag set down for this period (SMD-2298 PR 4b-3, the subject sweep's rule): its start refused, at the scheduler's
   * check or a period's, by its kind; any other end of its own `failed`, its lines saying why — the provider refusing
   * the request itself, its shape check's stop among them. Re-armed at the next period's start or a later rescan.
   */
  let retagDown: SleepHoldWhy | null = null;
  /** Re-tag held or set down in this period, or idle in a one-shot run: its pool left, so a one-shot run exits 1, said with why. */
  let retagLeft = false;
  let retagLeftWhy = "";
  /** Whether the period's re-tag was started: once a period, beside consolidation — again only after a stop for a key moved under it whose hold lifted in the period (review pass 5). */
  let retagStarted = false;
  /** Whether re-tag may run: one of the passes, its key fit, and neither held, set down nor held by a statement (N9). */
  const retagRuns = (): boolean => RETAG_OK && retagHeld === null && retagDown === null && !statementHeld.has("retag");
  /** The passes that start beside consolidation — the subject sweep, re-tag — which a period with extraction and consolidation held still gives their turn. */
  const laterRuns = (): boolean => subjectsRuns() || retagRuns();
  const laterTurn = (): string => (subjectsRuns() && retagRuns() ? "the subject sweep's and re-tag's turn" : retagRuns() ? "re-tag's turn" : "the subject sweep's turn");
  /** The key ob1_config records, and the hold it makes: one read. */
  const retagHoldNow = async (): Promise<{ held: "key" | null; named: string | null }> => {
    const [r] = (await sql`SELECT NULLIF(value, '') AS v FROM ob1_config WHERE key = 'retag_key'`) as { v: string | null }[];
    const named = r?.v ?? null;
    return { held: named !== null && named !== JOBS.retag ? "key" : null, named };
  };
  /**
   * The key hold in words: both keys, and the ways out — the corpus re-tagged under this stack's key by a --switch-key
   * run by hand, its dry run counting first, the scheduler's runs taking the rest; or the recorded key kept, its model
   * set back in deploy/.env, or this run from the tree whose tag prompt is its version.
   */
  const retagKeyLine = (named: string): string => {
    const shown = cleanForDisplay(named);
    const lead = `  re-tag held (key): ob1_config.retag_key is ${shown}, and this stack tags under ${JOBS.retag} (OB1_METADATA_MODEL, and this tree's tag prompt version ${METADATA_PROMPT_VERSION}) — the scheduler records the key when none is, and never switches one.`;
    // The ways out, defined once with preflight's sleep row (db/pass-keys.mjs's retagHoldWays, SMD-2298 PR 4b-4).
    return `${lead} ${retagHoldWays(named, cfg.metadataModel, METADATA_PROMPT_VERSION, shellWord, cleanForDisplay)} Read again at each idle poll, each period's start and while re-tag runs; the other passes run on`;
  };
  /**
   * Re-tag's hold as just read: said when it changes — held, or lifted, the next period with work re-tagging, or
   * (`inPeriod`) this period once its stopped run ends — and its pool left while it stands; lifted, its pool left no
   * more unless a set-down stands (review pass 6: a one-shot run whose hold lifted mid-period and whose re-tag drained
   * exited 1). True when it changed, for the row's next write (sayAside), which each caller makes.
   */
  const noteRetagHold = (now: { held: "key" | null; named: string | null }, inPeriod = false): boolean => {
    const changed = now.held !== retagHeld || (now.held === "key" && now.named !== retagNamed);
    if (changed && now.held === "key") err(retagKeyLine(now.named as string));
    else if (changed) out(`  re-tag's hold (key) is lifted: ob1_config.retag_key ${now.named === null ? `names no key now, and re-tag records ${JOBS.retag}` : `is ${JOBS.retag}, this stack's`} — ${inPeriod ? "re-tag starts again in this period once its stopped run ends" : "the next period with work re-tags"}`);
    if (changed && now.held === null && retagDown === null) retagLeft = false;
    retagHeld = now.held;
    retagNamed = now.named;
    if (now.held !== null) {
      retagLeft = true;
      retagLeftWhy = "re-tag is held (key)";
    }
    return changed;
  };
  /** Re-tag set down, in words: its own lines name the cause; this says what the scheduler does about it. `when`: " for this period", or nothing at the start's check. */
  const retagDownLine = (kind: SleepHoldWhy, when: string): string => {
    const cause = kind === "failed" ? "it ended by itself, its lines above saying why"
      : `its start is refused, its lines above naming the cause${kind === "identity" ? `; ${startRefusalRemedy(kind)}` : ""}`;
    retagLeftWhy = `re-tag was set down (${kind})`;
    return `  re-tag set down${when} (${kind}) — ${cause}, a setting mended in deploy/.env reaching it once the coordinator is recreated (up -d coordinator); the other passes run on, and the next period — begun by other work, or a later rescan of its pools — tries it again`;
  };
  /**
   * The row's `holds` (SMD-3379 PR 1c-4a, brain-info's SleepHold): re-embed
   * set aside on a model switch, or set down until the next period — neither
   * with a time — the subject sweep held or set down (SMD-3306 PR 6b-2), re-tag
   * held or set down (SMD-2298 PR 4b-3), and a
   * claim pass held for its start's retry, one whose refusal names no kind
   * holding nothing. Only a reason brain-info reads, which reads none of a
   * list with one it does not.
   */
  const holdList = (): SleepHold[] => {
    const list: SleepHold[] = [];
    for (const pass of PASSES) if (statementHeld.has(pass)) list.push({ pass, why: "statement", until: null });
    const why = statementHeld.has("reembed") ? null : reembedAside ? "model-switch" : reembedDown;
    if (why) list.push({ pass: "reembed", why, until: null });
    const su = statementHeld.has("subjects") ? null : subjectsHeld ?? subjectsDown;
    if (su) list.push({ pass: "subjects", why: su, until: null });
    const rt = statementHeld.has("retag") ? null : retagHeld ?? retagDown;
    if (rt) list.push({ pass: "retag", why: rt, until: null });
    if (retryHold && !list.some((h) => h.pass === retryHold!.pass)) list.push(retryHold);
    return list.filter((h) => (SLEEP_HOLD_WHY as readonly string[]).includes(h.why));
  };

  if (REEMBED_UNFIT === "width") err(`  re-embed: OB1_EMBEDDING_DIM (${EMBED.dim}) is no positive whole number of at most nine digits — re-embed does not run in sleep; the server refuses it too`);
  // The name not printed: what makes it unfit may be a character a log should not carry either.
  if (REEMBED_UNFIT === "model") err("  re-embed: OB1_EMBEDDING_MODEL is no model name this scheduler's row can carry (ASCII letters, digits and . _ : @ / + -, the name and its width at most 120 characters as <name>@<width>) — re-embed does not run in sleep; run bun db/reembed.ts by hand when it has work, as preflight says");

  if (opts.dryRun) {
    const [{ now }] = await sql`SELECT now() AS now`;
    const at = new Date(now);
    const [last] = await sql`
      SELECT (SELECT created_at FROM thought_audit WHERE actor_kind IS DISTINCT FROM 'ingested' AND (actor_context->>'background') IS NULL ORDER BY created_at DESC LIMIT 1) AS write`;
    const write = last.write ? new Date(last.write) : null;
    const left = write ? CAPTURE - (at.getTime() - write.getTime()) / 1000 : 0;
    out(`  last write: ${ago(at, write)}`);
    const recorded = await recordedModel();
    /** Whether a pass has work, as a period's start reads it (PR 1c-4b): re-embed's backlog only while no switch sets it aside. */
    let hasWork = false;
    for (const pass of PASSES) {
      if (pass === "reembed" && !REEMBED_OK) continue;
      if (pass === "subjects" && !SUBJECTS) continue;
      if (pass === "retag" && !RETAG_OK) continue;
      // Re-tag's (SMD-2298 PR 4b-3): held, the hold alone said, as the subject sweep's key hold is; else its pool as a
      // period would read it, and a first period's recording of the key said with its cost.
      const rt = pass === "retag" ? await retagHoldNow() : null;
      if (rt?.held === "key") {
        out(retagKeyLine(rt.named as string));
        continue;
      }
      // The subject sweep's: the pool the brain names, the rules' or the judge model's, its claims read as an idle
      // poll reads them; held, its pool is no work, and under another pool named its counts are no pool's the
      // scheduler would sweep, so the hold alone is said (SMD-3306 PR 6b-2, review pass 1, walkthrough).
      const su = pass === "subjects" ? await subjectsHoldNow() : null;
      if (su?.held === "key") {
        out(subjectsKeyLine(su.named as string));
        continue;
      }
      const job = su === null ? JOBS[pass] : su.rules ? SUBJECTS_RULES_POOL : SUBJECTS_MODEL_POOL;
      const p = await poolOf(sql, pass, job, SIG);
      // A claim in hand is another run's here, none the scheduler's: no work, as an idle poll reads it.
      const work = su === null ? !drained(p) : p.pending + p.unpooled > 0;
      if (work && !(pass === "reembed" && switched(recorded)) && !su?.held) hasWork = true;
      if (rt !== null) {
        const first = rt.named === null ? ` — no re-tag key recorded yet: the first period records ${job}${drained(p) ? "" : `, and re-tags these, one call to ${cleanForDisplay(cfg.metadataModel)} a thought`}` : "";
        out(`  ${pass} (${job}): ${p.claimed} in flight, ${p.pending} pending, ${p.unpooled} behind their tags and not yet in the pool or due again, ${p.failed} failed${drained(p) ? " — drained" : ""}${first}`);
      } else if (su === null) {
        out(`  ${pass} (${job}): ${p.claimed} in flight, ${p.pending} pending, ${p.unpooled} not yet in the pool, ${p.failed} failed${drained(p) ? " — drained" : joinsPast(p) ? ` — only ${p.stalled} stalled thought(s), which consolidation would join past` : ""}`);
      } else {
        // No pool named is the judge model's pool to come: the rules' is named by hand (review pass 2, mutant: a rules
        // clause here could never print).
        const pooling = su.named === null ? " — no subject pool named yet: the first period names it and pools every thought with no current subject, the rules first, then the judge model for the rest (the sweep's own dry run, --subjects --dry-run, counts them; the rules' pool, named first by hand with --subjects rules, keeps the judge model out)"
          : su.filled !== job ? " — its pooling unfinished, which the next period pools again" : !work && p.claimed === 0 ? " — drained" : "";
        out(`  subjects (${job}${su.rules ? ", the rules'" : ""}): ${p.claimed} in flight, ${p.pending} pending, ${p.later} set back behind the rest (asked once in the next period other work begins, or at their date), ${p.failed} failed${pooling}`);
      }
      if (pass === "reembed" && p.unlabelled) out(`  reembed: ${p.unlabelled} of those not yet in the pool are unlabelled — vectors from before migration 021, which the first periods re-embed and label`);
      if (pass === "reembed" && switched(recorded)) out(asideLine(recorded));
      if (su?.held === "judge") out(subjectsJudgeLine());
    }
    // The re-derive sweep's pool, as the first period would read it (SMD-2679): its orphans are work too (review pass 1 of PR 1c-4b).
    // A role that may call the function but not read the table is the sweep's to meet, not the dry run's to throw on (review pass 2).
    const census = sweepRead === "yes" ? await orphanCensus(sql).catch((e: Error) => e) : null;
    // One past the first window too, as a one-shot run walks the table (review pass 2 of PR 1c-4b), said as such: --follow
    // reaches it a window a rescan (review pass 3).
    const pastFirst = census !== null && !(census instanceof Error) && census.ids.length === 0 && census.windowed
      && ((await orphansFrom(sql, census.last, opts.signal).catch(() => null))?.found ?? false);
    if (census !== null && !(census instanceof Error) && (census.ids.length > 0 || pastFirst)) hasWork = true;
    out(!hasWork ? "  idle: no work — a period begins once a pass has some" : left <= 0 ? "  a period would begin now" : `  paused: a period would begin in ${Math.ceil(left)} s with no live write`);
    if (SIG !== undefined) {
      const held = await heldBack(sql, JOBS.extract, SIG, CUTS);
      if (held.total) out(`  held back across stops (${held.thoughts.length} of ${held.total}): ${held.thoughts.map(heldWords).join("; ")}`);
    }
    if (census !== null) {
      if (census instanceof Error) err(`  re-derive: could not read the lineage table (${census.message}) — the first period's sweep meets it too`);
      else out(`  re-derive: ${census.ids.length >= 500 ? "500 or more" : census.ids.length} thought(s) with a lineage row whose artifact is gone${census.windowed ? ", in the first window of 10,001 lineage rows — the periods walk the rest" : ""}${pastFirst ? `; one past it, which a one-shot run walks to and --follow reaches a window a rescan` : ""}`);
    }
    return 0;
  }

  // ── The passes' starts, checked once (SMD-2752) ──────────────────────────
  // Each pass's own start — its banner, the egress gate, the tables, the
  // model's probe, the worker key, extraction's recorded key — run once here
  // (the engines' `check`), so a misconfiguration ends the service at its
  // start rather than at the first period, or after extraction's backlog for
  // consolidation's judge. The passes each period starts leave their banner to
  // this. A provider that does not answer is no refusal: each pass waits for
  // it at its own start, as before. The check runs before this process's
  // heartbeat exists — its probes up to a minute each, a database outage as
  // long as it lasts — so preflight reads the last process's row meanwhile,
  // as during the start's reads above; a refusal, or an error the check
  // throws, ends the row failed (review passes 1 and 3). Its probes are model
  // calls at the service's start whatever the brain's traffic — one token to
  // each model, which on a tight GPU may swap a model in once per start.
  /**
   * The passes whose start got through in this process — the provider
   * answered their probe, the keys resolved — at this check or at a period's
   * start (onPass). A model or provider refusal at a later start is then one
   * a re-pull or a top-up can mend, and is retried (review pass 3 of
   * SMD-1794; the check feeds it since SMD-2752).
   */
  const begun = new Set<PassName>();
  for (const pass of PASSES) {
    // Re-embed's start is each period's, run only when its backlog has work,
    // and whatever refuses it sets it down for that period rather than ending
    // the scheduler (review pass 1, the maintainer's choice): no probe of the
    // embedding endpoint at the scheduler's start.
    if (pass === "reembed" || (pass === "subjects" && !SUBJECTS) || (pass === "retag" && !RETAG_OK)) continue;
    // Written in the callback, which control-flow analysis does not follow:
    // the cast keeps the declared type (SMD-1932's idiom).
    let result = null as StartResult | null;
    // A check that throws — a grant refused on a read, say — ends the row
    // failed before it propagates, as a pass that throws in a period does in
    // the loop below, rather than leave the last process's row (review pass 3).
    const checking = {
      url, env, workers: WORKERS, follow: opts.passFollowS ?? PASS_FOLLOW_S, signal: opts.signal, check: true, session: SESSION,
      onStart: (r: StartResult) => { result = r; }, writer: tagged(pass, () => false),
    };
    // The subject sweep's hold read first, so its check runs in the pool the brain names — the rules' asking no model —
    // and none runs while it is held; then its check, refused or throwing, sets the sweep down alone, the others
    // running on (SMD-3306 PR 6b-2, the maintainer's choice), as re-embed's set-down; another pool named since the
    // read is its key hold, read again.
    if (pass === "subjects") {
      const held = await atStart(subjectsHoldNow);
      if (held === null) { err(STOPPED_EARLY); return 130; }
      noteSubjectsHold(held);
      if (subjectsHeld !== null) continue;
      const swept = await sweepSubjects({ ...checking, model: JOBS.subjects !== SUBJECTS_RULES_POOL })
        .then((code) => ({ code, why: null }), (e: unknown) => ({ code: 1, why: e instanceof Error ? e.message : String(e) }));
      if (swept.code === 130) return 130;
      const kind = result && !result.ok ? result.refused : undefined;
      if (swept.code !== 0 && kind === "key") {
        const again = await atStart(subjectsHoldNow);
        if (again === null) { err(STOPPED_EARLY); return 130; }
        noteSubjectsHold(again);
      } else if (swept.code !== 0) {
        if (swept.why !== null) err(`  subjects: ${swept.why.split("\n")[0]}`);
        subjectsDown = downKind(kind);
        subjectsLeft = true;
        err(subjectsDownLine(subjectsDown, ""));
      }
      if (result?.ok && result.provider === "up") begun.add(pass);
      continue;
    }
    // Re-tag's the same way (SMD-2298 PR 4b-3): its hold read first, no check under it; its check refused or throwing
    // sets it down alone, the others running on; a key recorded since the read is its hold, read again.
    if (pass === "retag") {
      const held = await atStart(retagHoldNow);
      if (held === null) { err(STOPPED_EARLY); return 130; }
      noteRetagHold(held);
      if (retagHeld !== null) continue;
      const checked = await runRetag(checking).then((code) => ({ code, why: null }), (e: unknown) => ({ code: 1, why: e instanceof Error ? e.message : String(e) }));
      if (checked.code === 130) return 130;
      const kind = result && !result.ok ? result.refused : undefined;
      if (checked.code !== 0 && kind === "key") {
        const again = await atStart(retagHoldNow);
        if (again === null) { err(STOPPED_EARLY); return 130; }
        noteRetagHold(again);
      }
      // A key refusal no hold bears out sets it down `failed`, as the sweep's does.
      if (checked.code !== 0 && retagHeld === null) {
        if (checked.why !== null) err(`  retag: ${checked.why.split("\n")[0]}`);
        retagDown = downKind(kind);
        retagLeft = true;
        err(retagDownLine(retagDown, ""));
      }
      if (result?.ok && result.provider === "up") begun.add(pass);
      continue;
    }
    const code = await (pass === "extract" ? runExtract(checking) : runConsolidate(checking)).catch(async (e: unknown) => {
      await endAtStart().catch(() => {});
      throw e;
    });
    // The engine said its own "stopped before the pass began".
    if (code === 130) return 130;
    if (code !== 0) {
      const kind = result && !result.ok ? result.refused : undefined;
      err(refusedLine(pass, kind, "the scheduler does not start"));
      await endAtStart(kind);
      return code;
    }
    if (result?.ok && result.provider === "up") begun.add(pass);
  }
  // A stop during the checks, landed after the last of them returned: a stop before the run began.
  if (opts.signal?.aborted) {
    err(STOPPED_EARLY);
    return 130;
  }
  // ── The heartbeat ────────────────────────────────────────────────────────
  // Only --follow stamps, as only a follower does: one period leaves no row to go stale.
  const stamper: PassStamper = FOLLOW
    ? passStamper({ sql, worker: "sleep", intervalS: POLL, minEveryS: opts.minStampEveryS, reembedJob: REEMBED_JOB, retagJob: RETAG_JOB, onError: (e) => seen.migration || err(`  heartbeat: could not stamp heartbeat:sleep (${e.message}) — the scheduler goes on as it was; the row keeps its last word until a stamp lands`) })
    : { key: "", stamp: async () => {}, end: async () => {}, during: (p) => p, alive: async () => {} };
  /** Re-embed's word and the holds, for the row's next write (SMD-3379 PR 1c-4a: `holds` beside `aside`), and re-embed's back-off beside them (SMD-4254). */
  const sayAside = (): void => {
    stamper.aside?.(asideWord());
    stamper.holds?.(holdList());
    stamper.reembedBackoff?.(backoffMark());
  };
  sayAside();
  /** A statement hold's timeout and remedy, in words: with OB1_SLEEP_STATEMENT_TIMEOUT 0 the role's or the database's own timed it out (review pass 1 of PR 1c-4b). */
  const statementFix = n.statementTimeout
    ? `(${n.statementTimeout} s) — raise OB1_SLEEP_STATEMENT_TIMEOUT and recreate the coordinator`
    : "(the role's or the database's own; OB1_SLEEP_STATEMENT_TIMEOUT is 0) — raise that one, or set OB1_SLEEP_STATEMENT_TIMEOUT and recreate the coordinator";
  /**
   * The session settings on the row, with no clock (SMD-2679; PR 1c-4b), and
   * `stops` the passes a statement past its timeout holds (N9).
   */
  const sayBudget = (): void => stamper.budget?.({ minutes: 0, statementTimeoutS: n.statementTimeout, workMemMb: n.workMem, maintenanceWorkMemMb: n.maintenanceWorkMem, stops: statementHeld.size });
  sayBudget();
  // The last process's period, kept until this one begins one: a stamp writes
  // the whole value, and a restarted scheduler's first row read "no sleep
  // yet" in preflight (review pass 1 of SMD-2752 PR 3; SMD-2678's mark).
  if (FOLLOW) {
    // Through the start's outage wait, as the other start reads: a blip here
    // would drop the mark (review pass 2). A stop during the wait, or another
    // error, leaves it to the first period.
    const last = await atStart(() => lastSlept(sql)).catch(() => null);
    if (last) stamper.slept?.(last);
  }
  /**
   * The thoughts extraction holds back across its stops, on the row for
   * preflight's `sleep` row (SMD-2694): read at the first stamp idle or the
   * first poll in a period, after each period or resume, at least every
   * minute after — a thought held back is most often finished in a long
   * period, which ends once its pools drain, an hour or more later (review
   * pass 1) — and before the row ends; carried by the next write. A courtesy,
   * as the tail move is: a read that fails is said once and leaves the row's
   * last word on them.
   */
  let saidHeld = false;
  let heldAt = 0;
  const sayHeld = async (): Promise<void> => {
    if (SIG === undefined || !FOLLOW) return;
    heldAt = Date.now();
    try {
      stamper.held?.(await heldBack(sql, JOBS.extract, SIG, CUTS));
      // A later failure is said again (review pass 2).
      saidHeld = false;
    } catch (e) {
      // After a migration seen, its own cancel of the read: no news (review pass 6).
      if (!saidHeld && !seen.migration) err(`  could not read the thoughts its stops hold back (${(e as Error).message}) — the row keeps its last word on them`);
      saidHeld = true;
    }
  };
  // No read here: the first idle stamp reads them, as does a period's first poll.
  let saidStalled = false;
  const stalledUnread = (e: Error): void => {
    if (!saidStalled && !seen.migration) err(`  could not read the stalled thoughts (${e.message}) — consolidation joins only once the thoughts captured before the period began are extracted, never past a stalled one, while it stays unreadable; every poll reads it again`);
    saidStalled = true;
  };
  /** The row's end, the held thoughts read first: an operator's hand run since may have finished one. */
  const endRow = async (o: "stopped" | "failed", m?: MalformedBlock): Promise<void> => {
    // The watcher ended it already, without the held read (PR 1c-1).
    if (seen.migration) return;
    await sayHeld();
    await stamper.end(o, m);
  };
  const everyMs = Math.max(opts.minStampEveryS ?? MIN_STAMP_EVERY_S, POLL) * 1000;
  /** Each pass's last word in this period, and extraction's last judged block. */
  const words: Partial<Record<PassName, PassOutcome>> = {};
  let malformed: MalformedBlock | null | undefined;
  const sleepOutcome = (): "ok" | "failed" => (Object.values(words).includes("failed") ? "failed" : "ok");
  /**
   * The passes waiting at their start for a provider that does not answer,
   * as each says through its stamper: heartbeat:sleep carries them, so
   * preflight's row says the scheduler waits on the provider rather than
   * that its passes run (SMD-2752).
   */
  const waitingAtStart = new Set<PassName>();
  /**
   * The passes waiting mid-pass for a provider that stopped answering, as each
   * says through its stamper (providerWait): read by the poll (SMD-3008), and
   * carried by heartbeat:sleep beside the start's, so preflight's row says the
   * provider rather than that its passes run (SMD-2905).
   */
  const waitingMidPass = new Set<PassName>();
  /**
   * The passes whose last wait for a provider has had no answer yet (SMD-5704): in from a wait's start, out at the
   * provider's answer — as the wait ends on one, or, where a set-down or a stop of the pass ended the wait before, at
   * the pass's next start whose first probe it answers (startAnswered). The answer is marked on the row
   * (PassStamper.answered), which the coordinator's outage notice reads to know the pass is back; a start with no such
   * wait behind it marks nothing. A pass's ok word is no such answer: re-embed set down mid-wait stamps one.
   */
  const unanswered = new Set<PassName>();
  /** The pass's provider answered: marked on the row where a wait of its was unanswered, and whether it was. */
  const nowAnswered = (pass: PassName): boolean => {
    if (!unanswered.delete(pass)) return false;
    stamper.answered?.(pass);
    return true;
  };
  /**
   * Re-embed's clock for its bound and cap (SMD-4254 review pass 3, cold read): the scheduler's, stopped while a
   * period's gate is closed. A live write's pause holds the isolated drain at the gate, and the claim passes are paused
   * besides, so the pause is no hold of the isolation's; counted, it used up the cap, and the resume set re-embed down,
   * the thought pending after one crash and the back-off begun. `gatePaused` the closures' time in all, `gateClosedAt`
   * the one in hand's start.
   */
  let gatePaused = 0;
  let gateClosedAt: number | null = null;
  const reembedClock = (now = Date.now()): number => now - gatePaused - (gateClosedAt === null ? 0 : now - gateClosedAt);
  /** The gate closed: re-embed's clock stops. */
  const stopReembedClock = (): void => {
    gateClosedAt ??= Date.now();
  };
  /** The gate open, or a period begun: re-embed's clock runs again, the closure's time folded in. */
  const runReembedClock = (): void => {
    if (gateClosedAt !== null) gatePaused += Date.now() - gateClosedAt;
    gateClosedAt = null;
  };
  /**
   * Re-embed's wait mid-pass on an outage that made the thought in hand a
   * suspect (providerWait's byThought, SMD-4254): when it began on
   * re-embed's clock (`since`), the period's isolation counted as it began
   * (`earlier`), and whether the poll has said it leaves it running. The
   * poll leaves such a wait running up to REEMBED_THOUGHT_WAIT from its
   * start, and while the period's isolation stays under
   * REEMBED_THOUGHT_PERIOD, each on re-embed's clock; null while re-embed
   * waits on no such outage.
   */
  let reembedThoughtWait: { since: number; earlier: number; said: boolean } | null = null;
  /**
   * Re-embed's isolation in hand (SMD-4254, review pass 2, the maintainer's decision): from its first such wait's
   * start, on re-embed's clock, through the retries' calls and blame probes between its waits, until the
   * follower's next drain is not isolated — its suspects settled — or re-embed ends; null while none is.
   */
  let reembedIsolation: number | null = null;
  /**
   * A suspect of the isolation in hand recorded failed alone (SMD-4254 review pass 3, cold read): its limit then
   * begins no back-off. The crashing thought found and failed, the outage it leaves (the fourth wait, begun with
   * `blamed`) passing the cap re-armed the back-off blamedAlone had just reset. Cleared as the isolation ends.
   */
  let reembedBlamed = false;
  /** The period's ended isolations in all, in ms: begun again as each period begins (asleep). */
  let reembedIsolated = 0;
  /** The period's isolation at `now` on re-embed's clock, the one in hand counted: what REEMBED_THOUGHT_PERIOD caps. */
  const isolatedMs = (now = reembedClock()): number => reembedIsolated + (reembedIsolation === null ? 0 : now - reembedIsolation);
  /** The isolation in hand, if any, ended: its length counted to the period's. */
  const endIsolation = (): void => {
    if (reembedIsolation !== null) reembedIsolated += reembedClock() - reembedIsolation;
    reembedIsolation = null;
    reembedBlamed = false;
  };
  /**
   * The suspects re-embed's follower handed back at the pool's front in the period in hand (PassStamper.suspectBack;
   * SMD-4254 review pass 3): moved behind the pool at a set-down at a limit, or backed off (suspectsBehind).
   */
  const reembedSuspects = new Set<string>();
  /**
   * Re-embed's left wait for the row, or null (SMD-4254): its start on the database's clock — the wall-clock instant as
   * far back from now as the wait has run on re-embed's clock, so a pause does not count there either — its limits
   * beside it. Not while the back-off sets such an outage down at once: the poll does not leave it waiting.
   */
  const waitMark = (): ReembedThoughtWait | null => {
    const now = Date.now();
    if (reembedThoughtWait === null || !waitingMidPass.has("reembed") || reembedBackoff.skipping(now)) return null;
    return { since: onDbClock(now - (reembedClock(now) - reembedThoughtWait.since)), earlierS: Math.round(reembedThoughtWait.earlier / 1000), boundS: rowS(REEMBED_THOUGHT_WAIT), periodS: rowS(REEMBED_THOUGHT_PERIOD), backoffS: reembedBlamed ? 0 : rowS(reembedBackoff.windowMs) };
  };
  const sayWaiting = async (outcome?: "ok" | "failed"): Promise<void> => {
    stamper.waiting?.(PASSES.filter((p) => waitingAtStart.has(p)));
    stamper.waitingMidPass?.(PASSES.filter((p) => waitingMidPass.has(p)));
    // Re-embed left waiting, its limits beside it, for preflight's fix (SMD-4254).
    stamper.reembedWait?.(waitMark());
    await stamper.alive(outcome);
  };
  /** What a pass stamps goes to the sleep's row: its outcome mid-period, never an end, which is the scheduler's. */
  const through = (pass: PassName): PassStamper => ({
    key: stamper.key,
    async stamp(o, m) {
      words[pass] = o;
      if (m !== undefined) malformed = m;
      await stamper.alive(sleepOutcome(), malformed ?? undefined);
    },
    async end(o, m) {
      if (o === "failed") words[pass] = o;
      if (m !== undefined) malformed = m;
    },
    during: (p) => p,
    alive: async () => {},
    async startWait(on, answered) {
      if (on) {
        waitingAtStart.add(pass);
        unanswered.add(pass);
      } else waitingAtStart.delete(pass);
      if (!on && answered === true) nowAnswered(pass);
      await sayWaiting();
    },
    // A start whose first probe answered, no wait begun: stamped only where it marks an answer.
    async startAnswered() {
      if (nowAnswered(pass)) await sayWaiting();
    },
    async providerWait(on, byThought, answered) {
      if (on) {
        waitingMidPass.add(pass);
        unanswered.add(pass);
      } else waitingMidPass.delete(pass);
      if (!on && answered === true) nowAnswered(pass);
      // Each wait its own: its start is the bound's, taken as the word comes (SMD-4254). The first of an isolation
      // begins the isolation's count, which runs on between its waits (review pass 2).
      if (pass === "reembed") {
        reembedThoughtWait = null;
        if (on && byThought === true) {
          const now = reembedClock();
          reembedIsolation ??= now;
          reembedThoughtWait = { since: now, earlier: isolatedMs(now), said: false };
        }
      }
      // Re-embed's provider not answering is the provider's state, not a
      // failure (SMD-2679 PR 4b): the failed word its follower stamps as the
      // wait begins goes at once, not at the poll that sets it down, where the
      // row read failed for that poll. Extraction's wait reads failed, as before.
      const cleared = on && pass === "reembed" && words.reembed === "failed";
      if (cleared) delete words.reembed;
      await sayWaiting(cleared ? sleepOutcome() : undefined);
    },
    // Re-embed's drain not isolated, with no such wait in hand: the isolation's suspects settled — the crashing
    // thought recorded failed alone, or each re-embedded — so its count ends (SMD-4254, review pass 2).
    isolating(on) {
      if (pass !== "reembed" || on || reembedThoughtWait !== null) return;
      endIsolation();
    },
    // A suspect retried alone recorded failed, its own: the isolation worked, and the back-off ends (SMD-4254, review
    // pass 2, the maintainer's decision); a limit later in this isolation begins none (review pass 3), and the row says
    // so now, not at its next stamp.
    blamedAlone() {
      if (pass !== "reembed") return;
      reembedBackoff.reset();
      if (reembedIsolation !== null) reembedBlamed = true;
      sayAside();
      void stamper.alive().catch(() => {});
    },
    // A suspect handed back at the pool's front: moved behind it if re-embed is set down at a limit or backed off
    // (SMD-4254 review pass 3).
    suspectBack(id) {
      if (pass === "reembed") reembedSuspects.add(id);
    },
  });

  // ── The scheduler's stop ─────────────────────────────────────────────────
  let stopping = false;
  let hardStopped = false;
  let finished = false;
  /** Aborted by the first stop: the idle wait and the period's poll wake on it. */
  const onStop = new AbortController();
  const running: Running[] = [];
  // A pass's signal is its first stop, and aborting it again does nothing; its
  // PassStop called after that is the hard stop — the leases returned and the
  // call in hand aborted. A pass not yet begun has no PassStop: the signal
  // stops it before it claims. Either way the pass's own words for the stop
  // (a "signal" the operator did not send) are left out (`hushed`).
  const softStop = (p: Running): void => {
    p.hushed = true;
    if (!p.settled) p.abort.abort();
  };
  /** `cut`: the scheduler's own (setAside, or stopPasses for a reason of its own), counted on the thought in hand apart from its stops, which say a paused period's aborts (101, SMD-3060). */
  const hardStop = async (p: Running, cut = false): Promise<void> => {
    p.hushed = true;
    if (p.settled) return;
    p.abort.abort();
    await p.stop?.(cut ? { cut } : undefined);
  };
  const stop: PassStop = () => {
    if (finished) return null;
    if (stopping) {
      hardStopped = true;
      err("\n  second signal — the passes stop now, their leases returned");
      // The row ends before the CLI exits on the release (stopOnSignals), so
      // it reads stopped rather than running until it goes stale.
      // The row's end directly: the CLI exits 3 s after this signal, and the
      // held read would spend that (review pass 2); the row reads stopped,
      // and preflight names a stopped scheduler's held thoughts at its last word.
      return Promise.all(running.map((p) => hardStop(p))).then(() => stamper.end("stopped", malformed ?? undefined));
    }
    stopping = true;
    onStop.abort();
    for (const p of running) softStop(p);
    err("\n  stopping: the passes after the thought in hand (again to stop them now)");
    return null;
  };
  const abort = () => {
    if (stopping) return;
    stopping = true;
    onStop.abort();
    for (const p of running) softStop(p);
    err("\n  stopping: the passes after the thought in hand");
  };
  opts.signal?.addEventListener("abort", abort, { once: true });
  // A signal aborted during the start's reads has already fired, and a listener
  // added now never would (review pass 1).
  if (opts.signal?.aborted) abort();
  opts.onPass?.(stop);

  /** A database read that outlasts the database going away (worker-bootstrap.ts's throughOutage): null when a stop ended the wait. */
  const said = { down: false };
  const reading = <T>(read: () => Promise<T>): Promise<T | null> => throughOutage(read, { wake: onStop.signal, said, out, err });

  /** Aborted when a pass of the current period settles, so its poll wakes to read why. */
  let passEnded = new AbortController();
  /**
   * Consolidation's judge call limit, read as each call starts (SMD-3306 PR 6b-2, review passes 2 and 3, the
   * maintainer's choices): its own, and while the subject sweep's run asks the judge model beside it — started in the
   * period under the judge model's pool, and not yet ended — one of the sweep's calls too. On a model server of one
   * slot a call of consolidation's waits out the sweep's call in hand, and its limit, started before the request,
   * counts the wait: at its own 120 s, behind sweep calls of 130 s, 2 of 6 timed out and a claim failed, and behind
   * 250 s a provider outage was read where none was (the run-it reviewer's). So 1,020 s with the reasoning on, 420 s
   * off: a hung judgement takes that long a pair to notice, and a hung provider up to twice that, the probe after the
   * call getting the call's limit (review pass 3, run-it). A switch to the judge model's pool lengthens the next
   * call's, and the sweep's end — held, set down, refused at its start, switched to the rules' pool — shortens it
   * (review pass 3: read once, as consolidation started, it kept its own beside a sweep switched to the judge model's,
   * and the longer one beside a sweep refused at its start). SMD-3379 PR 2b, a slot's wait kept out of the limit,
   * replaces it.
   */
  const consolidateTimeoutS = (): number => {
    const own = opts.consolidateTimeoutS ?? JUDGE_TIMEOUT_S;
    const asking = sweepJob !== null && sweepJob !== SUBJECTS_RULES_POOL && running.some((r) => r.name === "subjects" && !r.settled);
    return asking ? own + (opts.subjectsTimeoutS ?? subjectsTimeoutS(subjectReasoningOn(cfg))) : own;
  };
  /** Whether the longer limit was said: once a process, as the sweep first starts under the judge model's pool. */
  let saidJudgeLimit = false;
  const start = (name: PassName, workers = WORKERS): Running => {
    const abort = new AbortController();
    // Once a migration is seen no pass starts: one after the watcher's stop
    // would run unstopped, and its writes into the migration (review pass 5).
    if (seen.migration) return { name, done: Promise.resolve(130), settled: true, code: 130, stop: null, abortInHand: null, abort, hushed: true, start: null, timedOut: false };
    // A pass whose statement timed out, kept for the next poll to hold until a restart (N9) — the restart's set-aside
    // keeps it — starts no second beside it, whose start would run the timed-out scan again (review pass 2 of PR 1c-4b).
    const timedOut = running.find((r) => r.name === name && r.timedOut);
    if (timedOut) return timedOut;
    // Nor is a pass a statement holds started again, from any branch: its start would run the timed-out scan (N9; review
    // pass 2 of PR 1c-4b: a both-held end or a drained-and-held end skipped left one started each period).
    if (statementHeld.has(name)) return { name, done: Promise.resolve(0), settled: true, code: 0, stop: null, abortInHand: null, abort, hushed: true, start: null, timedOut: false };
    const p: Running = { name, done: Promise.resolve(0), settled: false, code: null, stop: null, abortInHand: null, abort, hushed: false, start: null, timedOut: false };
    // The judge model's passes, consolidation and a model subject sweep (a rules sweep asks no model), yield to
    // extraction from the start of either to the period's end (SMD-4495), begun before its first call (review pass 1:
    // begun at the next poll, its first calls went out unheld) — a model sweep's own start too, where a statement holds
    // consolidation and the sweep has its turn alone (review pass 2).
    const judgePass = name === "consolidate" || (name === "subjects" && JOBS.subjects !== SUBJECTS_RULES_POOL);
    if (judgePass) startYield();
    // Re-tag yields to extraction too, and where the judge's model is another on the one local server waits on the
    // judge's calls besides, both begun before its first call (SMD-2298 PR 4b-3).
    if (name === "retag") {
      startYield();
      startJudgeWait();
    }
    // Its banner and its summary's queries are left out: the check said the
    // one at the scheduler's start, and the other is a scan the scheduler
    // would wait for at a period's end (SMD-2752). Its start is reported, so a
    // refusal is told apart.
    const common = {
      url, env, workers, follow: opts.passFollowS ?? PASS_FOLLOW_S, signal: abort.signal, stamper: through(name),
      banner: false, summary: false, session: SESSION,
      onStart: (r: StartResult) => { p.start = r; },
      onPass: (s: PassStop, a?: InHandAbort) => { p.stop = s; p.abortInHand = a ?? null; begun.add(name); },
      // The period's gate (SMD-3379 PR 1c-3b): closed while the brain is live; the claim passes' turn gate besides,
      // closed while re-embed has its turn mid-period (SMD-4384 review pass 2); the judge model's passes' yield besides
      // (SMD-4495).
      admit: name === "reembed" ? gate.admit : name === "retag" ? retagAdmit : judgePass ? judgeAdmit : claimAdmit,
      writer: tagged(name, () => p.hushed),
    };
    const ended = passEnded;
    // Extraction's stall floor is its own (consolidation counts no stall). The subject sweep takes common, its workers
    // and summary read by none of it, under the pool the brain names — the rules' asking no model — its claims bounded
    // by the period's (SMD-3306 PR 6b-2); consolidation its judge calls' limit, read at each call, beside it (review
    // passes 2 and 3).
    // Re-embed's waits on an outage that made a thought a suspect probe on a fixed interval, carrying nothing from the
    // last wait, so each fits the poll's bound (SMD-4254).
    p.done = (name === "reembed" ? runReembed({ ...common, thoughtProbeMs: REEMBED_THOUGHT_PROBE }) : name === "extract" ? runExtract({ ...common, stallFloorMs: opts.stallFloorMs })
      : name === "retag" ? runRetag(common)
      : name === "subjects" ? sweepSubjects({ ...common, model: JOBS.subjects !== SUBJECTS_RULES_POOL, ...(subjectsBound === null ? {} : { claimsBy: subjectsBound }), ...(opts.subjectsTimeoutS === undefined ? {} : { timeout: opts.subjectsTimeoutS }) })
      : runConsolidate({ ...common, ...(opts.consolidateTimeoutS === undefined ? {} : { timeout: opts.consolidateTimeoutS }), timeoutNow: consolidateTimeoutS, ...(DUMP ? { dump: DUMP } : {}) })).then((code) => {
      p.settled = true;
      p.code = code;
      ended.abort();
      return code;
    }, (e) => {
      p.settled = true;
      ended.abort();
      // A statement past the pass's statement_timeout ends the pass, not the
      // scheduler: the poll holds the pass until a restart (N9, SMD-2679).
      // Before, it rejected out of the sleep and the scheduler ended with 1.
      if (statementTimedOut(e)) {
        p.timedOut = true;
        p.code = 1;
        err(`  ${name}: a statement passed the pass's statement_timeout (${n.statementTimeout ? `${n.statementTimeout} s` : "the role's or the database's own"}) — ${(e as Error).message}; the pass ends`);
        return 1;
      }
      throw e;
    });
    // Handled now, read later: a pass that throws is rejected out of
    // stopPasses at the next poll, and until then the runtime would report it
    // unhandled — printed twice, and an in-process host's exit forced to 1
    // (review pass 4). allSettled still sees the rejection.
    p.done.catch(() => {});
    running.push(p);
    return p;
  };

  /**
   * Passes whose statement passed its statement_timeout, held until a restart
   * (N9, SMD-3379 PR 1c-4b): the failed word, said once, on the row's count and
   * holds; re-embed's as its set-down too. From the poll that finds them, and
   * from a stop's settling, which no poll may read after (review pass 3: one
   * landing as a period's end was read was dropped, its scan run again).
   */
  const holdTimedOut = (passes: readonly Running[]): void => {
    const fresh = passes.filter((p) => p.timedOut && !statementHeld.has(p.name));
    if (!fresh.length) return;
    for (const p of fresh) {
      statementHeld.add(p.name);
      words[p.name] = "failed";
      if (p.name === "reembed") {
        reembedDown = "statement";
        reembedLeft = true;
      }
    }
    err(`  ${fresh.map((p) => p.name).join(" and ")} held until a restart: a statement passed its statement_timeout ${statementFix}, or read the log for the statement; the other passes go on`);
    sayBudget();
    sayAside();
  };

  /**
   * Stop every pass — hard, the operator's second signal or a stop of the
   * scheduler's own; soft, a period done — and wait for each to return. A
   * pass that threw rejects here, once the others have stopped. `cut`: a
   * hard stop of the scheduler's own, not the operator's — a pass ended by
   * itself, a follower found outside, an error — counted on the thought in
   * hand as a cut (101, SMD-3060).
   */
  const stopPasses = async (hard: boolean, cut = false): Promise<void> => {
    if (hard) await Promise.all(running.map((p) => hardStop(p, cut)));
    else for (const p of running) softStop(p);
    const results = await Promise.allSettled(running.map((p) => p.done));
    holdTimedOut(running);
    running.length = 0;
    // A stopped pass waits for nothing, and each says so as its wait ends (the
    // engines' finally): defensive only, the set is empty here (review pass 1).
    if (waitingAtStart.size) {
      waitingAtStart.clear();
      stamper.waiting?.([]);
    }
    if (waitingMidPass.size) {
      waitingMidPass.clear();
      stamper.waitingMidPass?.([]);
    }
    if (reembedThoughtWait !== null) {
      reembedThoughtWait = null;
      stamper.reembedWait?.(null);
    }
    endIsolation();
    const thrown = results.find((r) => r.status === "rejected");
    if (thrown) throw (thrown as PromiseRejectedResult).reason;
  };

  /**
   * The thoughts a stop has taken, to the back of the queue as each period
   * begins (093's stops, at the text and windowing in force; review pass 5):
   * a wake's tail move dates them at the wake, so every capture of the awake
   * period after it queued behind them — a stalled thought then held the one
   * worker each sleep until the next wake, those captures unextracted all day
   * and the pool never all stalled. New work first, the long thoughts last,
   * and among them the least stalled first, then the order they had: dated
   * alike, claim_thoughts' tie fell the same way every sleep, so a stalled
   * thought could hold the worker ahead of a document still gaining windows,
   * or of one stall short of the join, and neither advanced (review pass 6).
   * Dated FORWARD_DAYS ahead, not now: a capture made during the period —
   * a sync write's, which pauses nothing — is enqueued at its own now(), and
   * behind a stalled thought dated at the period's start it waited out the
   * window in hand (SMD-3008). claim_thoughts orders by enqueued_at and reads
   * no clock (015), so the date is an order, not a delay; a wake's tail move
   * dates the thought(s) in hand now, and the next period dates every stopped
   * thought forward again. A courtesy, as the
   * wake's tail move is: one that fails is said once, and returns false.
   * A lapsed lease is moved too: a scheduler gone left it claimed, and the
   * next claim reaps it with its old date, ahead of the period's captures
   * (review pass 2).
   */
  let saidRetail = false;
  const stoppedLast = async (): Promise<boolean> => {
    if (SIG === undefined) return false;
    try {
      // A forward date outlives its stop record: a thought finished since (its
      // row deleted) and put back by a --retry-* flag or retry_failed keeps the
      // date and went behind every capture for up to 30 days. Dated now, then
      // moved forward again below if it is still a stopped thought (post-merge review).
      await sql`
        UPDATE thought_work_claims c SET enqueued_at = now()
         WHERE c.work_type = ${JOBS.extract} AND c.status = 'pending' AND c.enqueued_at > now()
           AND NOT EXISTS (SELECT 1 FROM extraction_progress e JOIN thoughts t ON t.id = e.thought_id
                            WHERE e.thought_id = c.thought_id AND e.work_type = c.work_type AND e.stops > 0 AND ${currentProgress(sql, SIG)})`;
      await sql`
        UPDATE thought_work_claims c SET enqueued_at = now() + make_interval(days => ${FORWARD_DAYS}) + o.rn * interval '1 microsecond'
          FROM (SELECT c2.thought_id, row_number() OVER (ORDER BY CASE WHEN e.gained > 0 THEN 0 ELSE e.stalled END, c2.enqueued_at, c2.thought_id) AS rn
                  FROM thought_work_claims c2 JOIN extraction_progress e USING (thought_id, work_type) JOIN thoughts t ON t.id = c2.thought_id
                 WHERE c2.work_type = ${JOBS.extract} AND (c2.status = 'pending' OR (c2.status = 'claimed' AND c2.ttl_expires_at < now()))
                   AND e.stops > 0 AND ${currentProgress(sql, SIG)}) o
         WHERE c.thought_id = o.thought_id AND c.work_type = ${JOBS.extract}`;
      return true;
    } catch (e) {
      if (!saidRetail) err(`  could not move the stopped thoughts behind new captures (${(e as Error).message}) — they are taken in queue order this period`);
      saidRetail = true;
      return false;
    }
  };

  /**
   * Followers found outside the scheduler after its start: a follower started
   * with it (both profiles at once) stamps only past its start probe. Each
   * poll, idle or in a period, reads them, and one found ends the run as the
   * start's refusal does (2).
   */
  let foreign: string[] = [];
  const outsideNow = async (): Promise<boolean> => {
    const found = await reading(() => followersOutside(sql, RETAG_OK));
    if (found && found.length) foreign = found;
    return foreign.length > 0;
  };

  /** When the idle scheduler last read its work whole on the rescan's clock (Date.now()), 0 for never: the rescan counts from it (PR 1c-4b); a read a vector brought forward is not counted (PR 1d). */
  let lastWhole = 0;
  /**
   * The next idle poll reads the work whole, once, apart from the rescan's clock: re-embed gave way at its share with
   * its pool left (SMD-4384), which no claim read sees — `workClaimed` skips re-embed — so it would wait for the rescan.
   */
  let wholeNext = false;
  /**
   * Where the last whole read stood on the vectors come (PR 1d), null before
   * the first: an idle poll with one come since reads the work whole, at most
   * once a VECTOR_FLOOR_MS after the end of the last whole read or a period's
   * end read — a vector arriving queues no claim, and it may give
   * consolidation a thought to judge.
   */
  let vectorsAt: VectorMark | null = null;
  /**
   * Whether a pass's claims hold work — a row pending or in hand under its
   * key, one index read (SMD-3379 PR 1c-4b): what an idle poll reads, a scan
   * of no table. A capture queues extraction's in its own transaction (016),
   * and the subject sweep's, its pool named (113). The sweep's as
   * subjectsPool reads them (SMD-3306 PR 6b-2): one a claim would take dated
   * at or before `bound` — the period's, or now() idle — or, in a period, one
   * its run took since `periodStart`, at any date; idle none in hand (review
   * pass 2, run-it: a claim an earlier period's run left stranded began a
   * period with nothing to do, and held it open to its lease's end).
   */
  const claimsBusy = async (pass: PassName, bound?: string, periodStart?: Date): Promise<boolean> => {
    if (pass !== "subjects") {
      return ((await sql`SELECT EXISTS (SELECT 1 FROM thought_work_claims WHERE work_type = ${JOBS[pass]} AND status IN ('pending', 'claimed')) AS busy`)[0] as { busy: boolean }).busy;
    }
    const inHand = periodStart === undefined ? sql``
      : sql` OR (status = 'claimed' AND NOT COALESCE(ttl_expires_at < now(), false) AND starts_with(worker_id, ${SUBJECTS_MINE}) AND claimed_at >= ${periodStart}::timestamptz)`;
    return ((await sql`SELECT EXISTS (SELECT 1 FROM thought_work_claims WHERE work_type = ${JOBS.subjects} AND status IN ('pending', 'claimed')
                                        AND ((${takeable(sql)} AND enqueued_at <= ${byWhen(sql, bound)})${inHand})) AS busy`)[0] as { busy: boolean }).busy;
  };
  /**
   * The passes that may begin a period (PR 1c-4b): none a statement holds
   * (N9); re-embed only with its key formed, not set aside on a model switch,
   * nor set down — a set-down re-arms at the next period's start, begun by
   * other work, or at the next rescan, so a re-embed refused again does not
   * begin a period every poll; the subject sweep only while it runs, neither
   * held nor set down, by the same rule (SMD-3306 PR 6b-2); re-tag only while it runs, by that rule too (SMD-2298 PR
   * 4b-3) — its claims a rebuild requeues show to each poll, and the rest of its backlog to a whole read.
   */
  const mayBegin = (pass: PassName): boolean =>
    !statementHeld.has(pass) && (pass !== "reembed" || (REEMBED_OK && reembedAside === null && reembedDown === null)) && (pass !== "subjects" || subjectsRuns())
    && (pass !== "retag" || retagRuns());
  /**
   * The work a period's start would read, whole (PR 1c-4b): each pass's pool
   * — re-embed's backlog, extraction's claims and the thoughts not yet in its
   * pool, consolidation's, the subject sweep's by its forward rule and its
   * pooling due (SMD-3306 PR 6b-2) — and the re-derive sweep's orphans. At the process's start,
   * the baseline, every RESCAN after, and as a vector come brings it forward
   * (PR 1d): what no claim row shows, a vector come for a thought extracted
   * already, the orphans a raw delete of a window or a replay leaves, a hand
   * run between two polls.
   */
  const workWhole = async (): Promise<boolean> => {
    // A one-shot run walks the census first, whatever else has work: it has no later read to walk on to, and its
    // period's sweep reads the window the walk reached (review passes 2 and 3 of PR 1c-4b: with a pool's work beside
    // them, orphans past the first window were never swept).
    let walkedFound = false;
    if (!FOLLOW && sweeps) {
      const walked = await orphansFrom(sql, sweepAfter, onStop.signal).catch((e: unknown) => { if (databaseUnavailable(e)) throw e; return null; });
      if (walked !== null) {
        sweepAfter = walked.at;
        walkedFound = walked.found;
      }
    }
    for (const pass of PASSES) {
      if (!mayBegin(pass)) continue;
      // A backlog a model switch would set aside at the period's start is no work: the record read here too, as the
      // dry run reads it, where at the process's start nothing has set re-embed aside yet (review pass 1 of PR 1c-4b).
      if (pass === "reembed") {
        const rec = await recordedModel();
        if (switched(rec)) {
          // Said and on the row while idle too, as a period's start says it: with no other work none begins, and the
          // switch went unsaid (review pass 2 of PR 1c-4b). The idle poll reads the record while aside.
          if (reembedAside?.recorded !== rec) {
            reembedAside = { recorded: rec };
            err(asideLine(rec));
            sayAside();
            // Failed and its pool left, as a period's set-aside reads (review pass 3: idle, the row read ok).
            words.reembed = "failed";
            reembedLeft = true;
            await stamper.stamp(sleepOutcome(), malformed ?? undefined);
          }
          continue;
        }
      }
      // Re-embed's backlog with this process's leases alone, another's live lease none of its work (review pass 2 of PR 1c-4b);
      // one of its own an earlier period stranded counts until its TTL, where a period reads only its own period's (review pass 3).
      // The subject sweep's with none in hand: idle no sweep runs, so another run's claim, a gone scheduler's live lease
      // or one an earlier period's run of this process left stranded begins no period (SMD-3306 PR 6b-2, review passes
      // 1 and 2).
      const p = pass === "extract" ? await poolOf(sql, pass, JOBS[pass], SIG, stalledUnread, false, startedAt)
        : pass === "subjects" ? await subjectsPool(sql, JOBS.subjects, { mineSince: null })
        : pass === "reembed" ? await poolOf(sql, pass, JOBS[pass], undefined, undefined, false, startedAt) : await poolOf(sql, pass, JOBS[pass]);
      if (!drained(p)) return true;
    }
    if (!sweeps) return false;
    if (!FOLLOW) return walkedFound;
    // A database not answering is waited out by the read around this one (review pass 2: one swallowed read a
    // one-shot run's "no work"); any other refusal is the re-derive sweep's to meet and say.
    const census = await orphanCensus(sql, { after: sweepAfter }).catch((e: unknown) => { if (databaseUnavailable(e)) throw e; return null; });
    if (census === null) return false;
    // A window with no orphans moves the sweep's place on, as a sweep of it would, so each whole read reads the next
    // and an orphan past the first window is found on a brain with no other work (review pass 1 of PR 1c-4b).
    if (census.ids.length === 0) sweepAfter = census.windowed ? census.last : null;
    return census.ids.length > 0;
  };
  /** The work an idle poll reads (PR 1c-4b): the claims of each pass that may begin a period, the subject sweep's by its forward rule (subjectsPool). */
  const workClaimed = async (): Promise<boolean> => {
    for (const pass of PASSES) if (pass !== "reembed" && mayBegin(pass) && (await claimsBusy(pass))) return true;
    return false;
  };
  /**
   * Idle (SMD-3379 PR 1c-4b, draft 5's work period): wait until a pass has
   * work and no live write has landed for CAPTURE seconds, re-stamping at
   * least every minute. The work is read whole at the first poll — the
   * process's baseline — and every RESCAN after, and as the passes' claims
   * between, a vector come bringing a whole read forward past the floor (PR
   * 1d): what a whole read found holds until the next, so work no claim
   * row shows is not forgotten while a live write holds the gate. With work
   * and the gate closed the row reads paused, since the closure began. The
   * database's now() as the period begins; null on a stop or followers found
   * outside; "none" for a one-shot run once a read finds no work.
   */
  const awaitWork = async (): Promise<Moment | "none" | null> => {
    let stampedAt = 0;
    let closedSince: string | null = null;
    /** The last whole read's answer in this wait: the claims read between cannot see what it saw. */
    let wholeWork = false;
    for (let first = true; !stopping; first = false) {
      if (await outsideNow()) return null;
      // The priority review, at most once an interval, whether or not a pass has work (SMD-3671).
      await priorityReview();
      // The window pass, every poll: a pointer's window closes while the brain is idle (SMD-2011).
      await windowPass();
      // A model switch's record put right while idle — a --switch-model run by hand, which writes no audited row —
      // read each poll, as a period reads it: the next read whole takes up re-embed's backlog.
      if (reembedAside !== null) {
        const rec = await reading(recordedModel);
        if (rec === null) return null;
        if (!switched(rec)) {
          out(`  re-embed's set-aside cleared: the brain ${rec === "" ? `records no embedding model now — the next period with work re-embeds, and records ${EMBED.model}` : `records ${EMBED.model}, this stack's — the next period with work re-embeds`}`);
          reembedAside = null;
          lastWhole = 0;
          sayAside();
          // Its failed word gone with it, as a period's clear does (review pass 2 of PR 1c-4b: the row read failed).
          if (words.reembed !== undefined) {
            delete words.reembed;
            await stamper.stamp(sleepOutcome(), malformed ?? undefined);
          }
        } else if (rec !== reembedAside.recorded) {
          // Moved to another model while aside: said, the row and its remedy naming the record now (review pass 3).
          reembedAside = { recorded: rec };
          err(asideLine(rec));
          sayAside();
        }
      }
      // The subject sweep's hold, read each poll (SMD-3306 PR 6b-2): a hand run's lift or switch writes no audited row.
      // Lifted, or another of its pools followed, the next read is whole: a pooling due shows in no claim row.
      if (SUBJECTS) {
        const held = await reading(subjectsHoldNow);
        if (held === null) return null;
        const was = subjectsHeld;
        const jobWas = JOBS.subjects;
        if (noteSubjectsHold(held)) {
          sayAside();
          if ((was !== null && subjectsHeld === null) || jobWas !== JOBS.subjects) lastWhole = 0;
        }
      }
      // Re-tag's, the same way (SMD-2298 PR 4b-3): a --switch-key by hand writes no audited row; lifted, the next read
      // is whole, its backlog showing in no claim row.
      if (RETAG_OK) {
        const held = await reading(retagHoldNow);
        if (held === null) return null;
        const was = retagHeld;
        if (noteRetagHold(held)) {
          sayAside();
          if (was !== null && retagHeld === null) lastWhole = 0;
        }
      }
      const due = Date.now() - lastWhole >= RESCAN * 1000;
      if (due && reembedDown !== null && !statementHeld.has("reembed")) {
        // The rescan re-arms a set-down re-embed — not one a statement holds until a restart (N9).
        reembedDown = null;
        sayAside();
      }
      // And a set-down subject sweep (SMD-3306 PR 6b-2), whose statement hold is apart — by a rescan after a whole read,
      // not the baseline's, so a refusal at the start's check reaches the row before the next period or rescan tries
      // the sweep again (review pass 1, cold read: the first read cleared it before the row's first write).
      if (due && lastWhole !== 0 && subjectsDown !== null) {
        subjectsDown = null;
        sayAside();
      }
      // And a set-down re-tag, by the same rule (SMD-2298 PR 4b-3).
      if (due && lastWhole !== 0 && retagDown !== null) {
        retagDown = null;
        sayAside();
      }
      // A vector come since the last whole read brings the next forward (SMD-3379 PR 1d): what it gives
      // consolidation shows in no claim, and would wait for the rescan. Not read once a whole read found work, which
      // holds until the period, nor while consolidation may begin none, nor within VECTOR_FLOOR_MS of the last read
      // whole, idle or at a period's end.
      const mark = vectorsAt;
      const come: { came: boolean; mark: VectorMark | null } | null = !due && !wholeWork && mark !== null && mayBegin("consolidate") && Date.now() - mark.atMs >= VECTOR_FLOOR_MS
        ? await reading(() => vectorCome(sql, mark, WAKE_SLACK)) : { came: false, mark };
      if (come === null) return null;
      vectorsAt = come.mark;
      const whole: boolean = due || come.came || wholeNext;
      wholeNext = false;
      // The mark taken before the whole read, so a vector committed during it is read again at the next poll.
      const read: boolean | null = await reading(whole ? async () => {
        const at = await vectorMark(sql, WAKE_SLACK);
        const found = await workWhole();
        // The floor from the read's end: a whole read longer than it would otherwise follow one another (review pass 2 of PR 1d).
        vectorsAt = { ...at, atMs: Date.now() };
        return found;
      } : workClaimed);
      if (read === null) return null;
      if (whole) {
        // The rescan's clock: a read a vector brought forward moves it not, so the rescan — and the re-arm of a
        // set-down re-embed it carries — keeps its hour through a stream of vectors (review pass 1 of PR 1d).
        if (due) lastWhole = Date.now();
        wholeWork = read;
      }
      const work = read || wholeWork;
      // A one-shot run with no work left at any read ends — at its first, or once what it found has gone while the
      // gate held it, done elsewhere (review pass 1 of PR 1c-4b: it idled on for ever).
      if (!work && !FOLLOW) return "none";
      // Read after the work, so a live write landing during a whole read — a scan of every thought, seconds on a
      // large brain — holds the gate rather than a period begun on top of it (review pass 2 of PR 1c-4b).
      const live = await reading(() => newestLive(sql, { secondsAgo: CAPTURE }));
      if (live === null) return null;
      if (work && live.write === null) {
        if (closedSince !== null) stamper.paused?.(null);
        return live.now;
      }
      const since = work && live.write !== null ? (closedSince ??= live.now.at.toISOString()) : null;
      if (since === null && closedSince !== null) closedSince = null;
      stamper.paused?.(since);
      if (Date.now() - stampedAt >= everyMs || first) {
        if (Date.now() - heldAt >= everyMs) await sayHeld();
        await stamper.alive();
        stampedAt = Date.now();
      }
      await sleepUnless(POLL * 1000, onStop.signal);
    }
    return null;
  };

  /** Said once: a sweep that failed, a replay's refusal, a table larger than one window — so none is a line every period. */
  let saidSweep = false;
  /** Whether every call of a sweep failing has been said: once, until a sweep's call succeeds (review pass 4: said every sleep). */
  let saidAllFailed = false;
  let saidReplay = false;
  let saidWindowed = false;
  /**
   * Where the next sweep's window begins: the lineage rows in id order after
   * this one, null for the start. Moved on once a window is swept whole — its
   * orphans fewer than the limit, nothing stopped — so successive periods walk
   * a table larger than one window, which read in no order the same first
   * rows every sleep and never reached an orphan past them (review pass 1).
   */
  let sweepAfter = null as string | null;
  /** How long a stopped sweep's call in hand may run before it is cancelled on the server: a lock it waits on would hold the period's end or the stop (review passes 1 and 2). */
  const SWEEP_GRACE_MS = 2000;
  /**
   * The sweep's lock wait, beside the budget's session: a call waiting on a
   * thought's row holds the supersession lock, which live deletes, edits and
   * reviews wait on — uncommitted, unseen by the live read. Past it the call is
   * passed over, tried again when the sweep comes round (review pass 3).
   */
  const SWEEP_LOCK_TIMEOUT = "2s";
  /**
   * The re-derive pass, first in each period (SMD-1794's order, SMD-2679):
   * rebuild_derived's orphans-only sweep over the lineage rows whose artifact
   * is gone (rebuild.ts's sweepOrphans) — no model, at most its 500 thoughts —
   * on a connection of its own under the budget's session, the live read every
   * --poll seconds meanwhile: a live write or a stop stops it between
   * thoughts, its call in hand given SWEEP_GRACE_MS before it is cancelled on
   * the server; a live write ends the period, the next beginning once the
   * gate is open (SMD-3379 PR 1c-4b). A courtesy, as the
   * tail move is: an error is said once and the passes go on; a replay's
   * refusal stops it, said once; a call refused its privilege (42501) or a
   * function gone (42883) ends the sweeps for this process.
   */
  const sweep = async (fromUs: number): Promise<"woken" | "stopped" | null> => {
    if (!sweeps) return null;
    const halt = new AbortController();
    const client = openSql(url, { max: 1, session: { ...SESSION, lock_timeout: SWEEP_LOCK_TIMEOUT } });
    let replayed = false;
    /** The sweep's backend, read first on its one connection: what a stop past the grace cancels. */
    let pid = 0;
    /** The first call a failure skipped, said in the summary. */
    let skippedFirst = "";
    const tag = (l: string) => l.replace(/^ {2}/, "  [re-derive] ");
    const run = (async () => {
      pid = Number((await client`SELECT pg_backend_pid() AS pid`)[0].pid);
      return sweepOrphans(client, {
        after: sweepAfter, stopOnReplay: true, signal: AbortSignal.any([halt.signal, onStop.signal]), ...(opts.sweepLimit === undefined ? {} : { limit: opts.sweepLimit }),
        // One thought whose call always fails is passed over, so the rest of
        // its window is reached; the database going away, a privilege or a
        // function gone are not (review pass 2). A call cancelled by the stop
        // never reaches here: sweepOrphans reads its signal first. The thought
        // is named, so the operator can find it (review pass 4).
        skipFailure: (e, thought) => {
          const code = (e as { errno?: string }).errno;
          if (databaseUnavailable(e) || code === "42501" || code === "42883") return false;
          skippedFirst ||= `${thought}: ${(e as Error).message}`;
          return true;
        },
        writer: {
          out: (l) => out(tag(l)),
          // A replay's refusal is the session's: said once, not once a thought.
          err: (l) => {
            if (!/refused REPLAYING/.test(l)) return err(tag(l));
            replayed = true;
            if (!saidReplay) err("  re-derive: this session is a replay (ob1.projecting_replay, a database- or role-level default) — rebuild_derived refuses every call, so the sweep stops at its first; each period tries one");
            saidReplay = true;
          },
        },
      });
    })().then((r) => ({ r }), (e: unknown) => ({ e: e as Error }));
    /** Why the sweep was stopped, if it was: none of these is a failure to say (review pass 2). */
    let why = null as "woke" | "stopping" | null;
    /** The live write that stopped it, said as the passes' pause is (review pass 4). */
    let wokeBy = "";
    let ended = null as { r?: SweepResult; e?: Error } | null;
    try {
      while (ended === null) {
        ended = await Promise.race([run, sleepUnless(POLL * 1000, onStop.signal).then(() => null)]);
        if (ended !== null) break;
        // Null only when a stop ended an outage's wait.
        const live = stopping ? null : await reading(() => newestLive(sql, { us: fromUs }));
        if (live !== null) {
          sleptUntil = live.now.at;
          dbClock = { db: live.now.at.getTime(), at: Date.now() };
        }
        const woken = live === null ? null : live.write;
        if (woken !== null) wokeBy = `write at ${woken.at.toISOString()}`;
        why = stopping || live === null ? "stopping" : woken !== null ? "woke" : null;
        if (why === null) continue;
        halt.abort();
        const grace = () => Bun.sleep(SWEEP_GRACE_MS).then(() => null);
        ended = await Promise.race([run, grace()]);
        if (ended === null) {
          // A call waiting on a lock outlives a closed socket on the server,
          // holding the supersession lock as it waits: cancelled there, it
          // rolls back and lets go (review pass 2: close({ timeout: 0 })
          // closed nothing on Bun 1.4.3 while a query was in flight).
          // On a connection of the sweep's own role: a caller's client may be another's, which may not signal it (review pass 3).
          if (pid) {
            const killer = openSql(url, { max: 1 });
            await killer`SELECT pg_cancel_backend(${pid})`.catch(() => {});
            await killer.close({ timeout: 1 }).catch(() => {});
          }
          ended = await Promise.race([run, grace()]);
          if (ended === null) {
            await client.close({ timeout: 1 }).catch(() => {});
            ended = await run;
          }
        }
      }
    } finally {
      // A live read that throws leaves here too: the sweep stops before its next call (review pass 4).
      halt.abort();
      await client.close({ timeout: 1 }).catch(() => {});
    }
    const woke = why === "woke";
    if (ended.e) {
      const code = (ended.e as { errno?: string }).errno;
      if (code === "42501" || code === "42883") {
        sweeps = false;
        err(`  re-derive: ${ended.e.message} — the periods sweep no more in this process${code === "42501" ? "; rebuild_derived runs over four groups' tables, so grant the role every group (bun db/migrate.ts --grant <role>) and restart the scheduler" : ""}`);
      } else if (!saidSweep && why === null) {
        saidSweep = true;
        const on = (ended.e as { thought?: string }).thought;
        err(`  re-derive: the sweep failed (${on ? `${on}: ` : ""}${ended.e.message}) — the passes go on; each period tries it again`);
      }
    } else if (ended.r) {
      const r = ended.r;
      saidSweep = false;
      // Only a sweep that made a call speaks for the session's replay (review pass 2).
      if (!replayed && r.touched + r.refused + r.failed > 0) saidReplay = false;
      if (r.deleted || r.failed) {
        const skipped = r.failed ? `; ${r.failed} thought(s) whose call failed passed over (${skippedFirst}), tried again when the sweep comes round` : "";
        // The limit cut it: the next period reads this window again (review pass 4: the progress was not said), begun
        // at the next idle poll, which reads the work whole — the orphans left show in no claim row (review pass 2 of
        // PR 1c-4b: they waited for the rescan).
        const cut = !r.whole && !r.stopped ? ` — the first ${r.thoughts} orphaned thought(s) of this window; ${FOLLOW ? "the next period goes on" : "the next run goes on"}` : "";
        out(`  re-derive: ${r.deleted} orphaned lineage row(s) swept over ${r.touched} thought(s)${skipped}${r.stopped && !replayed ? ` — stopped before the rest${FOLLOW && why !== "stopping" ? ", which the next period sweeps" : ""}` : cut}`);
      }
      // Every orphan's call failing is the sweep's own trouble — a grant, a
      // trigger — more than one bad thought's: said on stderr once, until a
      // sweep's call succeeds (review passes 3 and 4).
      if (r.failed > 0 && r.failed === r.thoughts) {
        if (!saidAllFailed) err(`  re-derive: every call of this period's sweep failed (${skippedFirst}) — the passes go on; each period tries again`);
        saidAllFailed = true;
      } else if (r.touched > 0) saidAllFailed = false;
      // A window swept whole moves the cursor on; one stopped, or cut at the
      // limit, is read again.
      if (r.whole) {
        if (r.windowed && !saidWindowed) out("  re-derive: the lineage table holds more than one window of 10,001 rows — each period sweeps the next, once the one before is swept whole");
        saidWindowed ||= r.windowed;
        sweepAfter = r.windowed ? r.last : null;
      } else if (!r.stopped) lastWhole = 0;
    }
    if (stopping) return "stopped";
    if (woke) {
      out(`  paused: a live ${wokeBy} during the re-derive sweep — the period ends, the next beginning once no live write has landed for ${CAPTURE} s`);
      return "woken";
    }
    return null;
  };

  /** The database's now() at the period's last read: the end of its `slept` mark (SMD-2678). */
  let sleptUntil = new Date(0);
  /**
   * A work period from `since` (SMD-3379 PR 1c-4b): the re-derive sweep, then re-embed
   * alone while it has work, for its share at most, re-embed and the claim passes then taking turns (SMD-4384),
   * extraction alone until the thoughts captured before the period began are extracted (SMD-4468),
   * then consolidation beside it and the subject sweep beside that (SMD-3306
   * PR 6b-2), a live write pausing them. Returns one of:
   * "woken" on a live write during the re-derive sweep; "done" once its pools drain, or
   * every pass with work is held; "stopped" on a stop, the passes
   * stopped before it returns, inside the heartbeat's `during`; or, for a pass
   * that ended by itself (a refusal), its name, its code and whether it had
   * got past its start in this period; or "outside" when a poll found a
   * follower running outside it, the passes stopped (hard) first.
   */
  const asleep = async (since: Moment): Promise<"woken" | "done" | "stopped" | "outside" | { pass: PassName; code: number; started: boolean; refused?: StartRefusal }> => {
    for (const k of PASSES) delete words[k];
    // The last period's set-down gone before the re-derive sweep, whose clock reads it (review pass 4: the row kept its word).
    reembedLeft = false;
    shareLeft = false;
    subjectsLeft = false;
    retagLeft = false;
    // Re-embed's isolations on outages that made a thought a suspect are capped a period: the count begins again
    // (SMD-4254, review pass 2), its clock running (a stop mid-pause left it stopped: review pass 3). The back-off is
    // not: it runs on the scheduler's clock across periods; this period has set nothing down at once yet.
    endIsolation();
    reembedIsolated = 0;
    reembedSuspects.clear();
    runReembedClock();
    if (reembedSkipped) {
      reembedSkipped = false;
      sayAside();
    }
    // Not a statement's hold, which lasts until a restart (N9; review pass 1 of PR 1c-4b).
    if (reembedDown !== null && !statementHeld.has("reembed")) {
      reembedDown = null;
      sayAside();
    }
    // The subject sweep's set-down too, its statement hold apart (SMD-3306 PR 6b-2).
    if (subjectsDown !== null) {
      subjectsDown = null;
      sayAside();
    }
    // And re-tag's (SMD-2298 PR 4b-3).
    if (retagDown !== null) {
      retagDown = null;
      sayAside();
    }
    passEnded = new AbortController();
    let wake = AbortSignal.any([onStop.signal, passEnded.signal]);
    const stopped = async (): Promise<"stopped"> => {
      await stopPasses(hardStopped);
      return "stopped";
    };
    // Its hold read again as the period begins, said once it changes, and the period's bound on its claims taken from
    // the period's start (SMD-3306 PR 6b-2).
    if (SUBJECTS) {
      const held = await reading(subjectsHoldNow);
      if (held === null) return stopped();
      if (noteSubjectsHold(held)) sayAside();
    }
    subjectsBound = usText(since.us + SET_BACK_AHEAD_MS * 1000);
    sweepJob = null;
    // Re-tag's hold read again as the period begins, said once it changes (SMD-2298 PR 4b-3).
    if (RETAG_OK) {
      const held = await reading(retagHoldNow);
      if (held === null) return stopped();
      if (noteRetagHold(held)) sayAside();
    }
    retagStarted = false;
    const beside = [subjectsRuns() ? "the subject sweep" : "", retagRuns() ? "re-tag" : ""].filter(Boolean).join(" and ");
    out(`  working: a pass has work and no live write has landed for ${CAPTURE} s — ${sweeps ? "the re-derive sweep, then " : ""}extracting, then consolidating${beside ? ` and ${beside} beside it` : ""}, until the pools drain${REEMBED_OK ? ", re-embed first when it has work" : ""}`);
    sleptUntil = since.at;
    // An audit row carries its transaction's start: a capture begun before the
    // period and committed after it was not visible when it began, and is
    // dated before. The live reads reach that far back — within the capture
    // just read, where nothing visible then can stand.
    const from = since.us - Math.min(CAPTURE, WAKE_SLACK) * 1_000_000;
    // The re-derive pass first, before the passes claim (SMD-1794's order).
    const swept = await sweep(from);
    if (swept === "stopped") return stopped();
    if (swept === "woken") return "woken";
    // The priority review after it, at most once an interval (SMD-3671); a stop during it starts no pass.
    await priorityReview();
    // The window pass after it (SMD-2011); a stop during it starts no pass.
    await windowPass();
    if (stopping) return stopped();
    // ── The pause (SMD-3379 PR 1c-3b) ──────────────────────────────────────
    // A live write closes this period's gate: the passes stay up and wait at it
    // between thoughts, windows and pairs, holding no claim between thoughts,
    // and go on once CAPTURE has passed with no live write. A closed poll
    // starts, restarts, joins and sets aside nothing; it aborts a call in hand
    // past ABORT_AFTER_MS (N12, lease.ts' abortInHand), consolidation's at most
    // CONSOLIDATE_ABORTS an hour, the subject sweep's SUBJECTS_ABORTS (SMD-3306
    // PR 6b-2). The period ends once its pools drain, a live write no end of it
    // (PR 1c-4b).
    gate = liveGate();
    turnGate = liveGate();
    endYield();
    yieldGate = liveGate();
    judgeGate = liveGate();
    /** The live read's lower bound: the last poll's now less the slack, so a long period's read stays short. */
    let readFrom = from;
    /** The newest live write seen, and when it landed, in the database's epoch microseconds: the capture counts from the landing. */
    let lastWrite: number | null = null;
    let landedAt = 0;
    let lastNow: number | null = null;
    /** When the gate closed (Date.now()), 0 while open. */
    let closedAt = 0;
    /** Calls aborted in this closure; extraction's since the last move behind newer work; each capped pass's in the cap's hour (ABORT_CAPS). */
    let abortedNow = 0;
    let abortedExtract = 0;
    const cappedAborts: Partial<Record<PassName, number>> = {};
    const saidAbortCap = new Set<PassName>();
    /** When the cap's window began (Date.now()): an hour on, the count starts again. */
    let capFrom = Date.now();
    /** The row written now, its outcome only from a pass that stamped one: else it keeps its last word (SMD-2752 PR 3's rule). */
    const sayOutcome = async (): Promise<void> => {
      if (Object.keys(words).length) await stamper.alive(sleepOutcome(), malformed ?? undefined);
      else await stamper.alive();
    };
    /** Whether the stopped thoughts can be moved behind newer work: a restart for it is no use otherwise. */
    let reorders = await stoppedLast();
    let consolidating = false;
    /** Consolidation joined on the backlog alone: the subject sweep waits for extraction's whole pool (SMD-4468 review pass 2). */
    let sweepWaits = false;
    /**
     * When the claim passes' turn began, on re-embed's clock (a pause not counted), null before their first; and when
     * re-embed's pool may next be read for their turn's end (SMD-4384 review pass 1, the maintainer's choice:
     * alternate turns).
     */
    let claimsFrom: number | null = null;
    let turnReadAt = 0;
    /**
     * Extraction set aside while consolidation goes first (review pass 5):
     * when extraction holds only stalled thoughts, starting it would claim one
     * at once, and on a one-slot model its window held the slot the judge
     * waited for until the wake aborted it — joining past judged nothing. It
     * starts once consolidation's pool drains, so a long period still reaches
     * the stalled thought.
     */
    let parked = false;
    /**
     * Extraction restarted for work that landed behind a stalled thought in
     * hand (SMD-3008): the polls in a row that read it so — two, so a second
     * worker between its claims, or a capture racing the join, is not one —
     * and when it last was, at most once a minute.
     */
    let behindPolls = 0;
    let restartedAt = 0;
    const restartEvery = opts.restartEveryMs ?? RESTART_EVERY_MS;
    /**
     * Extraction's pool as this period reads it: 093's stalled read, this run's claims, the claims alone when asked;
     * and its backlog when asked, which consolidation's join waits for (SMD-4468, backlogCut) — the join's read alone
     * (review pass 2: the others read the whole pool).
     */
    const extractPool = (claimsOnly = false, withBacklog = false) => poolOf(sql, "extract", JOBS.extract, SIG, stalledUnread, claimsOnly, startedAt, withBacklog ? usText(since.us) : undefined);
    /**
     * Extraction let out of the set-aside while consolidation waits for its
     * provider — at its start, or mid-pass (providerWait) — for the
     * newer work only: its pool would not drain until the judge answered, and
     * extraction got nothing for the period (SMD-3008). Set aside again once it
     * reaches the stalled thought(s), which wait for consolidation as before,
     * so the judge, on the same chat endpoint, never queues behind their
     * window when it answers. Let out at most once a minute, the restart's bound.
     */
    let aside = false;
    const judgeWaits = (): boolean => waitingAtStart.has("consolidate") || waitingMidPass.has("consolidate");
    /**
     * Extraction stopped hard and taken out of the period's passes, for the
     * join, the restart, the let-out's set-aside and the drain's alike — a
     * cut of the scheduler's own, counted apart from the stops (101). True
     * when a stop landed while it settled: no
     * pass starts after it, nor stamps a row a second signal has ended (review
     * pass 6).
     */
    const setAside = async (): Promise<boolean> => {
      const ex = running.find((r) => r.name === "extract");
      if (ex) {
        await hardStop(ex, true);
        await ex.done.catch(() => {});
        // One whose statement timed out stays, for the poll to hold until a
        // restart (N9): dropped here, the stop was lost (review pass 1).
        if (!ex.timedOut) running.splice(running.indexOf(ex), 1);
        // Its settling aborted the period's pass-ended signal, which the poll
        // waits on: re-armed, or every poll after returned at once and the
        // rest of the period read the database without pause (review pass 5).
        passEnded = new AbortController();
        wake = AbortSignal.any([onStop.signal, passEnded.signal]);
      }
      return stopping;
    };
    /** The claim passes' first start, as each sleep's was before re-embed ran first: false when a stop landed during its read. */
    const startClaims = async (): Promise<boolean> => {
      // Their turn begins (SMD-4384 review pass 1).
      claimsFrom ??= reembedClock();
      // Extraction held by a statement past its timeout (N9): consolidation alone, unless held too (PR 1c-4b).
      if (statementHeld.has("extract")) {
        if (!statementHeld.has("consolidate")) {
          start("consolidate");
          consolidating = true;
        }
        return true;
      }
      const firstPool = SIG === undefined ? null : await reading(() => extractPool());
      if (SIG !== undefined && firstPool === null) return false;
      // Never past to a consolidation a statement holds: it starts in no period, and would hold extraction parked for good.
      if (firstPool && joinsPast(firstPool) && !statementHeld.has("consolidate")) {
        out(`  extraction holds only ${firstPool.stalled} thought(s) that ${SLEEP_STALLED_JOIN} or more long hard stops in a row took with no window gained — consolidating first; extraction resumes once its pool drains`);
        start("consolidate");
        consolidating = true;
        parked = true;
      } else {
        start("extract");
      }
      return true;
    };
    /**
     * Re-embed set aside from now on, said and on the row — briefly at each
     * later period: a model switch it will not make, at a period's start or its
     * own refusal.
     */
    const setReembedAside = async (recorded: string): Promise<void> => {
      // The period's outcome reads failed while it is aside: a switch the operator mends (review pass 2).
      words.reembed = "failed";
      reembedLeft = true;
      // Said again at each period, briefly: each period's log says why re-embed did not run (review pass 3).
      if (reembedAside?.recorded === recorded) {
        out(`  re-embed set aside: the brain still records ${recorded}, this stack ${EMBED.model}`);
        return;
      }
      reembedAside = { recorded };
      err(asideLine(recorded));
      await sayReembed();
    };
    /** The row written now with re-embed's word, not at the next pass's stamp, which a reader would read past (review pass 2). */
    const sayReembed = async (): Promise<void> => {
      sayAside();
      await stamper.alive(sleepOutcome(), malformed ?? undefined);
    };
    /**
     * The record read again finds no switch: the set-aside cleared, said, the
     * row's word gone. At a period's start re-embed runs in it; at a poll, the
     * next period with work re-embeds (review pass 4: the start said the next).
     */
    const takeUpReembed = async (recorded: string, atStart = false): Promise<void> => {
      const when = atStart ? "re-embed runs in this period when it has work" : "the next period with work re-embeds";
      out(`  re-embed's set-aside cleared: the brain ${recorded === "" ? `records no embedding model now — ${when}, and records ${EMBED.model}` : `records ${EMBED.model}, this stack's — ${when}`}`);
      reembedAside = null;
      delete words.reembed;
      // Its backlog shows in no claim row: the next idle poll reads the work whole (review pass 1 of PR 1c-4b).
      if (!atStart) lastWhole = 0;
      await sayReembed();
    };
    /**
     * Re-embed ended by itself — or, stopped, ended otherwise than the stop
     * asks: a throw (its reason said, which the pass does not say itself:
     * review pass 2, a privilege refused read only "it ended by itself"), a
     * statement past its timeout, a 2 — a model switch sets it aside, anything
     * else sets it down for this period. False when a stop ended the record's read.
     */
    const reembedEnded = async (re: Running): Promise<boolean> => {
      const why = re.timedOut ? null : await re.done.then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));
      if (why !== null) err(`  reembed: ${why.split("\n")[0]}`);
      const rec = re.code === 2 && !re.timedOut ? await reading(recordedModel) : "";
      if (rec === null) return false;
      if (switched(rec)) await setReembedAside(rec);
      else {
        const refused = re.start && !re.start.ok ? re.start.refused : undefined;
        // A statement past its timeout holds re-embed until a restart, as any pass (N9, PR 1c-4b).
        if (re.timedOut) {
          statementHeld.add("reembed");
          sayBudget();
        }
        await setReembedDown(re.timedOut ? "statement" : refused && (REEMBED_DOWN as readonly string[]).includes(refused) ? (refused as ReembedDown) : re.code === 2 ? "provider" : "failed");
      }
      return true;
    };
    /**
     * Re-embed stopped and taken out of the period's passes — its pool drained,
     * or its provider not answering — after the thought in hand: true when a
     * stop landed meanwhile (setAside's rule). Its settling aborted the poll's
     * pass-ended signal, re-armed here.
     */
    const endReembed = async (): Promise<boolean> => {
      const re = running.find((r) => r.name === "reembed");
      if (re) {
        softStop(re);
        const threw = await re.done.then(() => false, () => true);
        // Taken out whatever it ended with; one that ended otherwise than the stop asks — a statement timeout of
        // its own, a throw, a model switch landing as its pool drained (review passes 1 and 2) — read as such.
        running.splice(running.indexOf(re), 1);
        passEnded = new AbortController();
        wake = AbortSignal.any([onStop.signal, passEnded.signal]);
        if ((re.timedOut || threw || re.code === 2) && !(await reembedEnded(re))) return true;
      }
      return stopping;
    };
    /**
     * The suspects re-embed's follower handed back at the pool's front this period (reembedSuspects), moved behind the
     * pool (SMD-4254 review pass 3, the maintainer's decision), as re-embed is set down at a limit or backed off, its
     * leases returned: at the front, the crashing thought among them was every next period's first claim, which crashed
     * the provider again, so a period backed off re-embedded nothing and the one after met the provider still down.
     * Dated now, as setBackAborted's set-back is (lease.ts' setBack): behind every row pooled before it, ahead of every
     * thought captured after — so under a steady inflow each period still claims it before that period's new captures,
     * a new note waiting about one crash length (review pass 4: a median 120-228 s measured), and on an idle brain the
     * move pays at the next rescan. Pending rows alone — one re-embedded, recorded failed or claimed meanwhile is not
     * the pool's to move. A courtesy, as stoppedLast is: one that fails is said, and the period goes on. The rows moved.
     */
    const suspectsBehind = async (): Promise<number> => {
      if (reembedSuspects.size === 0) return 0;
      const ids = [...reembedSuspects];
      reembedSuspects.clear();
      try {
        const rows = (await sql`
          UPDATE thought_work_claims SET enqueued_at = now()
           WHERE work_type = ${JOBS.reembed} AND status = 'pending' AND thought_id = ANY(${sql.array(ids, "TEXT")}::uuid[])
          RETURNING 1 AS ok`) as { ok: number }[];
        return rows.length;
      } catch (e) {
        err(`  could not move re-embed's suspects behind its pool (${(e as Error).message}) — its next turn claims them first`);
        return 0;
      }
    };
    /** The words for what set re-embed down: its own lines name the cause; this says what the scheduler does about it. */
    const downCause: Record<ReembedDown, string> = {
      provider: "the embedding provider refused it (a key, credit, or the request itself)",
      model: "the embedding model is not served",
      egress: "the egress policy refuses its call",
      tables: "a table it needs is missing",
      usage: "its configuration is refused",
      statement: `a statement passed its statement_timeout ${statementFix}, or read the log for the statement`,
      outage: "its provider is not answering",
      failed: "it ended by itself",
    };
    /**
     * Re-embed set down for this period: said, on the row; the next period with
     * work tries again, an outage's the claim passes' whole turn's end first
     * unless backing off (SMD-4384). The period's outcome reads failed for a cause the
     * operator mends — a refusal, a statement timeout, a throw — so preflight's
     * row flags it before it reads `aside`; not for its provider not answering,
     * the provider's state (review pass 2).
     */
    const setReembedDown = async (kind: ReembedDown): Promise<void> => {
      reembedDown = kind;
      reembedLeft = true;
      if (kind === "outage") delete words.reembed;
      else words.reembed = "failed";
      err(kind === "statement"
        ? `  re-embed held until a restart — ${downCause[kind]}; the other passes run on`
        : `  re-embed set down for this period — ${downCause[kind]}; the other passes run on, and ${kind === "outage" && REEMBED_SHARE > 0 ? "the end of their whole turn, or " : ""}the next period — begun by other work, or the next rescan of its pools — tries re-embed again`);
      await sayReembed();
    };
    /**
     * The subject sweep's start beside consolidation (SMD-3306 PR 6b-2), once extraction has drained or been joined past:
     * once a period, and never stopped in it, its claims bounded by the period's (claimsBy), so it waits as at an empty
     * pool once nothing at or before the bound is left — a thought set back in the period not asked again in it — and
     * the period's end stops it holding no claim (review pass 1, cold read and run-it, the maintainer's choice: a turn
     * that stopped it once no thought was due stopped it with its last due thought in hand, which then ran under a
     * stopping run's rules — N12's aborts and the probe after a timeout off, a transient error after the stop asked
     * again by a run begun afresh, 30 times in 90 s — and a set-back was asked at its date alone).
     */
    const startSweep = (): void => {
      if (!subjectsRuns() || sweepJob !== null) return;
      out(`  the subject sweep starts beside consolidation, under ${JOBS.subjects}${JOBS.subjects === SUBJECTS_RULES_POOL ? ", the rules' pool: no model asked" : ""}`);
      sweepJob = JOBS.subjects;
      start("subjects");
      if (sweepJob !== SUBJECTS_RULES_POOL && !saidJudgeLimit) {
        saidJudgeLimit = true;
        out(`  consolidation's judge calls get ${consolidateTimeoutS()} s each while the subject sweep asks the judge model: their own and one of the sweep's, which a call can wait out on a model server of one slot`);
      }
    };
    /**
     * Re-tag's start beside consolidation (SMD-2298 PR 4b-3, the maintainer's choice of 2026-11-27): at the subject
     * sweep's point, once extraction's whole pool has drained or a statement holds it — re-tag calls extraction's own
     * model, and a capture's extraction goes first — once a period, stopped in it only by a key recorded under it
     * (review pass 1), and started again should that hold lift in the period (pass 5): its follower pools again at every
     * pass, and the period's end stops it holding no claim. Where no key is recorded its run records this
     * stack's, as a first run by hand does, and re-tags what is behind it.
     */
    const startRetag = (): void => {
      if (!retagRuns() || retagStarted) return;
      retagStarted = true;
      out(`  re-tag starts beside consolidation, under ${JOBS.retag}${retagNamed === null ? ` — no key recorded yet: it records ${JOBS.retag}, and re-tags what is behind it, one call to ${cleanForDisplay(cfg.metadataModel)} a thought` : ""}`);
      start("retag");
    };
    /**
     * The subject sweep ended (SMD-3306 PR 6b-2), which ends no period and no scheduler, as re-embed's end does not:
     * stopped with nothing of its own to say (0, or 130 at a hard stop), it is done; else its hold read again — another
     * pool named (its 2), a trip holding its judge model (its 3) — and held, said; or the other of this stack's pools
     * named, an operator's switch, which it starts again under; or set down for this period, said: its start's refusal
     * by its kind, anything else `failed`, its lines saying why — the provider's refusal of a question, a grant refused,
     * the pool's name blanked under the judge model's pool, the database lost past its start, its naming or pooling
     * broken off, another judge model's trip, a 0 unasked, or a throw, whose reason is said here, as the pass says none
     * (re-embed's rule). The row is written now. False when a stop ended the read.
     */
    const subjectsEnded = async (su: Running): Promise<boolean> => {
      const why = await su.done.then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));
      if (why === null && su.hushed && (su.code === 0 || su.code === 130)) return true;
      if (why !== null) err(`  subjects: ${why.split("\n")[0]}`);
      const held = await reading(subjectsHoldNow);
      if (held === null) return false;
      noteSubjectsHold(held);
      if (subjectsHeld === null && sweepJob !== null && JOBS.subjects !== sweepJob) {
        // Named away to the other of this stack's pools: no failure of its own, the sweep started again under it.
        delete words.subjects;
        sweepJob = null;
      } else {
        if (subjectsHeld === null) {
          const refused = su.start && !su.start.ok ? su.start.refused : undefined;
          subjectsDown = downKind(refused);
          subjectsLeft = true;
          err(subjectsDownLine(subjectsDown, " for this period"));
        }
        // Failed whatever its run's own end said: a refusal, an end of its own and a throw end its row failed (its
        // finally), a 0 unasked says stopped (review pass 1, mutant: dropped, only a 0 unasked would tell).
        words.subjects = "failed";
      }
      sayAside();
      await sayOutcome();
      return true;
    };
    /**
     * Re-tag ended (SMD-2298 PR 4b-3), which ends no period and no scheduler, as the subject sweep's end does not:
     * stopped with nothing of its own to say (0, or 130 at a hard stop), it is done; else its hold read again — another
     * key recorded (its refusal `key`) — and held, said; or set down for this period, said: its start's refusal by its
     * kind, anything else `failed`, its lines saying why — the provider refusing the request itself, its shape check's
     * stop among them, a grant refused, the database lost past its start, a 0 unasked, or a throw, whose reason is said
     * here. The row is written now. False when a stop ended the read.
     */
    const retagEnded = async (rt: Running): Promise<boolean> => {
      const why = await rt.done.then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));
      // Stopped as its key moved, it may start again in the period should the key be put back before the next poll reads
      // it (review pass 5: lifted while it finished the thought in hand, re-tag was never restarted, and the claims its
      // follower had pooled held the period open for good); held still, retagRuns keeps it out.
      if (why === null && rt.hushed && (rt.code === 0 || rt.code === 130)) {
        retagStarted = false;
        return true;
      }
      if (why !== null) err(`  retag: ${why.split("\n")[0]}`);
      const held = await reading(retagHoldNow);
      if (held === null) return false;
      noteRetagHold(held);
      if (retagHeld === null) {
        const refused = rt.start && !rt.start.ok ? rt.start.refused : undefined;
        retagDown = downKind(refused);
        retagLeft = true;
        err(retagDownLine(retagDown, " for this period"));
      }
      words.retag = "failed";
      sayAside();
      await sayOutcome();
      return true;
    };
    // Re-embed first (SMD-1794's order, SMD-2679 PR 4b): consolidation judges
    // neighbours by vector, so the vectors are made current before it runs.
    // Only when its backlog has work — an empty one starts no pass, so no
    // probe loads the embedding model for nothing — and not while a model
    // switch sets it aside; the record is read again at each period. A width
    // or model name that forms no key its row carries keeps re-embed out of
    // sleep whatever the record says (SMD-3486).
    const recorded = await reading(recordedModel);
    if (recorded === null) return stopped();
    if (REEMBED_OK && switched(recorded)) await setReembedAside(recorded);
    else if (reembedAside !== null) await takeUpReembed(recorded, true);
    /**
     * Whether re-embed is this period's at all (SMD-4384 review pass 3, ci-parity's [38r]): not set aside at its start,
     * its key formed, no statement holding it. A set-aside cleared at a poll mid-period — a --switch-model run by hand —
     * takes no turn in it: the next period re-embeds, as before, and a one-shot run exits 1 with its pool left.
     */
    const reembedThisPeriod = REEMBED_OK && reembedAside === null && !statementHeld.has("reembed");
    /**
     * Re-embed's pool as this period reads it: the leases this process can
     * work — its own taken in this period, not one an earlier period's failed
     * release stranded, which its follower could not claim either (review
     * pass 2).
     */
    const reembedPool = () => poolOf(sql, "reembed", JOBS.reembed, undefined, undefined, false, since.at);
    /** Whether re-embed's pool is this period's work: not set aside, not set down, its key formed. */
    const reembedRuns = (): boolean => REEMBED_OK && reembedAside === null && reembedDown === null && !statementHeld.has("reembed");
    /** A claim pass's claim pending or in hand: extraction's, consolidation's, the subject sweep's by the period's bound — one index read a pass (SMD-4384 review pass 1). */
    const claimsWork = async (): Promise<boolean> =>
      (!statementHeld.has("extract") && (await claimsBusy("extract"))) || (!statementHeld.has("consolidate") && (await claimsBusy("consolidate")))
      || (subjectsRuns() && (await claimsBusy("subjects", subjectsBound ?? undefined, since.at))) || (retagRuns() && (await claimsBusy("retag")));
    /**
     * The claim passes behind: of the passes running now, a claim of this run's in hand, or one pending since before
     * the last turn floor — what their followers have had a poll to claim (SMD-4384 review pass 2). Not caught up
     * while it holds. A claim pending since then is none: 016's trigger pools each capture for extraction at once, and
     * 113's into the named subject pool, so under an inflow one is always pending between their followers' polls, and
     * caught up only by an empty pool they never were — a vector waited out the whole turn. Of the passes running only
     * (review pass 3, cold read): consolidation's rows while it has not joined, or the subject sweep's before it
     * starts, are no turn's work — under an inflow consolidation joins only once the backlog is extracted (SMD-4468) —
     * and another process's lease is not theirs. A thought dated ahead — a stopped thought set last, a sweep's set-back
     * — is none either: it waits for the newer work by design. The subject sweep's by the period's bound, as claimsBusy
     * reads it.
     */
    const claimsBehind = async (): Promise<boolean> => {
      for (const pass of ["extract", "consolidate", "subjects", "retag"] as const) {
        if (statementHeld.has(pass) || !running.some((r) => r.name === pass && !r.settled)) continue;
        const bound = pass === "subjects" ? sql` AND enqueued_at <= ${byWhen(sql, subjectsBound ?? undefined)}` : sql``;
        const [r] = (await sql`
          SELECT EXISTS (SELECT 1 FROM thought_work_claims WHERE work_type = ${JOBS[pass]}
                           AND ((status = 'claimed' AND claimed_at >= ${startedAt}::timestamptz AND NOT COALESCE(ttl_expires_at < now(), false))
                             OR (status = 'pending' AND enqueued_at < now() - make_interval(secs => ${TURN_FLOOR / 1000})${bound}))) AS behind`) as { behind: boolean }[];
        if (r.behind) return true;
      }
      return false;
    };
    /**
     * Thoughts not yet in extraction's pool, which no claim row shows — on a fresh brain, or after an extraction key's
     * switch, no trigger pools a capture until extraction's first pass records the key (SMD-4384 review pass 2:
     * re-embed never gave way there) — read whole, a scan, at most once a turn floor. Consolidation's work with no
     * claim row comes as extraction finishes a thought, which claims show.
     */
    /**
     * Re-tag's pool, as the period's end reads it, its work kept a turn floor once found (SMD-2298 PR 4b-3, review pass 7):
     * its backlog read is a scan of every thought beside its tags row — a median 357 ms at 300,000 thoughts and 1,009 ms
     * at a million, against 46 and 130 for extraction's unpooled scan — and the end read ran it at every poll its claims
     * were all settled, the backlog waiting for its follower's next pooling a turn floor (its --follow) apart. Read again
     * once the turn floor has passed, so the period ends at most a turn floor late, never early: a drained read is kept
     * for nothing.
     */
    let retagWorkUntil = 0;
    const retagDrained = async (): Promise<boolean> => {
      if (Date.now() < retagWorkUntil) return false;
      const d = drained(await retagPool(sql, JOBS.retag));
      if (!d) retagWorkUntil = Date.now() + TURN_FLOOR;
      return d;
    };
    let unpooledReadAt = 0;
    let unpooledWork = false;
    const claimsUnpooled = async (): Promise<boolean> => {
      if (statementHeld.has("extract")) return false;
      if (Date.now() < unpooledReadAt) return unpooledWork;
      unpooledReadAt = Date.now() + TURN_FLOOR;
      unpooledWork = !drained(await extractPool());
      return unpooledWork;
    };
    /** The claim passes due to start, re-embed having ended by itself: started after this poll's live read (review pass 2). */
    let claimsDue = false;
    let reembedding = false;
    /** When re-embed's turn began, on its clock: its share counts from here (SMD-4384). */
    let reembedFrom = 0;
    /**
     * Re-embed's turn begun, alone: at the period's start, or mid-period once the claim passes have had theirs, which
     * wait at their turn gate meanwhile (SMD-4384 review pass 2). Each turn its own share, counted from here, and its
     * own isolation's count and cap (REEMBED_THOUGHT_PERIOD), as a period's was: the claim passes are held at most the
     * two a turn.
     */
    const reembedTurn = (): void => {
      endIsolation();
      reembedIsolated = 0;
      reembedSuspects.clear();
      start("reembed");
      reembedding = true;
      reembedFrom = reembedClock();
    };
    /**
     * Re-embed's turn over: the claim passes start, the first time in the period, or go on from their turn gate, their
     * turn counted from now (SMD-4384 review pass 2).
     */
    const resumeClaims = async (): Promise<boolean> => {
      if (claimsFrom === null) return startClaims();
      claimsFrom = reembedClock();
      turnReadAt = 0;
      turnGate.open();
      return true;
    };
    if (reembedRuns()) {
      const backlog = await reading(reembedPool);
      if (backlog === null) return stopped();
      if (!drained(backlog)) {
        const unlabelled = backlog.unlabelled ? ` (${backlog.unlabelled} of them unlabelled: vectors from before migration 021, which nothing vouches for)` : "";
        out(`  re-embedding ${backlog.pending + backlog.claimed + backlog.unpooled} thought(s) to ${EMBED.model} first${unlabelled} — extraction starts once that pool drains${REEMBED_SHARE > 0 ? ` or re-embed has had its ${REEMBED_SHARE / 1000} s share, or caught up, with a claim pass's work waiting` : ""}`);
        reembedTurn();
      }
    }
    if (!reembedding && !(await startClaims())) return stopped();
    for (;;) {
      if (stopping) return stopped();
      const readAt = readFrom;
      const live = await reading(() => newestLive(sql, { us: readAt }));
      if (live === null) return stopped();
      sleptUntil = live.now.at;
      dbClock = { db: live.now.at.getTime(), at: Date.now() };
      const nowUs = live.now.us;
      // A write newer than any seen: it stays new, read again, until a poll
      // reaches the pause below — one cut short by a pass's end (re-embed's
      // set-down) acts on it at the next (review pass 3).
      const wrote = live.write !== null && (lastWrite === null || live.write.us > lastWrite);
      const lastNowBefore = lastNow;
      lastNow = nowUs;
      // A thought held back finished in this period is not named until the next resume otherwise.
      if (Date.now() - heldAt >= everyMs) await sayHeld();
      if (await outsideNow()) {
        // A soft stop that landed during the reads keeps its own: the thought
        // in hand finished, not abandoned (review pass 2).
        await stopPasses(hardStopped || !stopping, !hardStopped);
        return "outside";
      }
      // A stop that landed during the reads wins: the passes it stopped have
      // settled, one waiting at its start at once (130), and would read as
      // ended by themselves — the row failed, not stopped (review pass 1). A
      // pass that throws still rejects out of the stop, the row ended failed.
      if (stopping) return stopped();
      // A statement past statement_timeout holds its pass until a restart (N9,
      // SMD-3379 PR 1c-4b), before anything else read in this poll: the scan
      // that timed out is not run again on its own, the other passes go on,
      // and the period ends once they drain. A changed setting needs a
      // recreate, which is a restart.
      const timedOut = running.filter((p) => p.timedOut && p.name !== "reembed");
      if (timedOut.length) {
        holdTimedOut(timedOut);
        for (const p of timedOut) running.splice(running.indexOf(p), 1);
        passEnded = new AbortController();
        wake = AbortSignal.any([onStop.signal, passEnded.signal]);
        await sayOutcome();
        continue;
      }
      // A pass that ended by itself before the pause is read first: a refusal
      // and a live call in one poll would otherwise read as the pause alone.
      const ended = running.find((p) => p.settled);
      // Re-embed ending by itself ends no period and no scheduler (review pass
      // 1, the maintainer's choice): a model switch — refused at its start, or
      // the record moved under it (a follower exits 2 then, its start long
      // through) — sets it aside; anything else — refused at its start (its
      // kind), mid-pass (the provider refusing the request itself, 2), a
      // statement past its timeout — sets it down for this period, held until a
      // restart (N9). The claim passes start.
      const reEnded = running.find((p) => p.name === "reembed" && p.settled);
      if (reEnded) {
        running.splice(running.indexOf(reEnded), 1);
        passEnded = new AbortController();
        wake = AbortSignal.any([onStop.signal, passEnded.signal]);
        if (!(await reembedEnded(reEnded))) return stopped();
        if (reembedding) {
          reembedding = false;
          claimsDue = true;
        }
        continue;
      }
      // The subject sweep ending ends no period and no scheduler either (SMD-3306 PR 6b-2, the maintainer's choice):
      // done, held or set down (subjectsEnded), the other passes running on.
      const suEnded = running.find((p) => p.name === "subjects" && p.settled);
      if (suEnded) {
        running.splice(running.indexOf(suEnded), 1);
        passEnded = new AbortController();
        wake = AbortSignal.any([onStop.signal, passEnded.signal]);
        if (!(await subjectsEnded(suEnded))) return stopped();
        continue;
      }
      // Nor does re-tag's (SMD-2298 PR 4b-3): done, held or set down (retagEnded), the others running on.
      const rtEnded = running.find((p) => p.name === "retag" && p.settled);
      if (rtEnded) {
        running.splice(running.indexOf(rtEnded), 1);
        passEnded = new AbortController();
        wake = AbortSignal.any([onStop.signal, passEnded.signal]);
        if (!(await retagEnded(rtEnded))) return stopped();
        continue;
      }
      if (ended) {
        // A pass that threw rejects out of stopPasses, after the others stop,
        // so past it the pass returned a code; a 0 unasked is no success.
        await stopPasses(true, true);
        const code = ended.code || 1;
        err(`  ${ended.name} ended by itself (exit ${ended.code}) — the period stops`);
        return { pass: ended.name, code, started: ended.stop !== null, refused: ended.start && !ended.start.ok ? ended.start.refused : undefined };
      }
      // The key moved under a running re-tag (SMD-2298 PR 4b-3, review pass 1): its run reads ob1_config.retag_key once,
      // at its start, so after a --switch-key by hand it would re-tag the rest of its pass under the key it began with —
      // a corpus's first re-tag hours of calls, each wasted now that another key is the target. The period's end reads
      // the pool under this stack's key, so it ends all the same, the hold read at the next idle poll. Read each poll
      // while it runs, one row; held, it is stopped after the thought in hand, said.
      const rtRunning = running.find((p) => p.name === "retag" && !p.settled);
      if (rtRunning) {
        const held = await reading(retagHoldNow);
        if (held === null) return stopped();
        // Said on the row either way: held, or lifted again before the stopped run settled (review pass 6: the row kept
        // the hold once it lifted here, and no later read saw a change to write).
        if (noteRetagHold(held, true)) {
          if (retagHeld !== null) softStop(rtRunning);
          sayAside();
          await sayOutcome();
        }
      }
      // The write acted on from here: it landed at its own date, or — one
      // committed late, dated before the last read's now — at that read, and
      // on the period's first read at this one, whose last was the sweep's: the
      // capture counts from there. In a period a live write only pauses it (PR 1c-4b).
      if (wrote) {
        lastWrite = live.write!.us;
        landedAt = Math.max(lastWrite, lastNowBefore ?? nowUs);
      }
      // The read's window moves here too, so a write left new reads again however old (review pass 4).
      readFrom = Math.max(from, nowUs - WAKE_SLACK * 1_000_000);
      const meets = wrote && !gate.closed;
      if (meets) {
        gate.close();
        closedAt = Date.now();
        // Re-embed's bound and cap do not count the pause (SMD-4254 review pass 3).
        stopReembedClock();
        abortedNow = 0;
        out(`  paused: a live write at ${live.write!.at.toISOString()} — the passes wait between thoughts, windows and pairs until no live write for ${CAPTURE} s`);
        stamper.paused?.(live.now.at.toISOString());
        await sayOutcome();
      }
      if (gate.closed) {
        if (nowUs - landedAt >= CAPTURE * 1_000_000) {
          // Open again, in order: an aborted thought, set back now, moved
          // behind the newer work before a worker claims; the held thoughts and
          // the row; then the gate, which lets the waiters go.
          if (abortedExtract > 0) {
            reorders = await stoppedLast();
            abortedExtract = 0;
            if (stopping) return stopped();
          }
          const pausedFor = Date.now() - closedAt;
          closedAt = 0;
          out(`  resumed: no live write for ${CAPTURE} s — the passes go on (paused ${Math.round(pausedFor / 1000)} s${abortedNow ? `, ${abortedNow} call(s) in hand aborted` : ""})`);
          stamper.paused?.(null);
          // Re-embed's clock runs again, and a left wait's start on the row moves past the pause (SMD-4254 review pass 3).
          runReembedClock();
          stamper.reembedWait?.(waitMark());
          await sayHeld();
          await sayOutcome();
          gate.open();
        } else {
          // N12: a call in hand past the bound aborted, the thought set back
          // and the worker going on to wait at the gate; never in a poll that
          // may cut, which a closed poll is not.
          let n = 0;
          /** Of them, re-tag's: one may be its shape check's note, no thought's, which sets nothing back (SMD-2298 PR 4b-1). */
          let retagN = 0;
          if (Date.now() - capFrom >= CONSOLIDATE_CAP_WINDOW_MS) {
            for (const k of Object.keys(cappedAborts) as PassName[]) delete cappedAborts[k];
            saidAbortCap.clear();
            capFrom = Date.now();
          }
          for (const p of running) {
            if (p.settled || !p.abortInHand) continue;
            const cap = ABORT_CAPS[p.name];
            if (cap !== undefined && (cappedAborts[p.name] ?? 0) >= cap) {
              if (!saidAbortCap.has(p.name)) out(`  paused: ${p.name === "subjects" ? "the subject sweep's" : "consolidation's"} calls aborted ${cap} times this period's hour — its calls run through the pauses until the hour is out`);
              saidAbortCap.add(p.name);
              continue;
            }
            const k = p.abortInHand(ABORT_AFTER_MS);
            if (cap !== undefined) cappedAborts[p.name] = (cappedAborts[p.name] ?? 0) + k;
            if (p.name === "extract") abortedExtract += k;
            if (p.name === "retag") retagN += k;
            n += k;
          }
          if (n > 0) {
            abortedNow += n;
            out(`  paused: ${n} call(s) in hand past ${ABORT_AFTER_MS / 1000} s aborted — set back in the queue, extraction's answered windows kept${retagN > 0 ? "; re-tag's shape check, if one was among them, sets no thought back and is asked again at the next refusal" : ""}`);
          }
          behindPolls = 0;
          await sleepUnless(POLL * 1000, wake);
          continue;
        }
      }
      // While aside, the record read each poll: a --switch-model run by hand
      // writes no audited row, so it pauses nothing, and the row asked for it
      // for as long as the brain stayed asleep (review pass 2).
      if (reembedAside !== null) {
        const rec = await reading(recordedModel);
        if (rec === null) return stopped();
        if (!switched(rec)) await takeUpReembed(rec);
      }
      if (claimsDue) {
        claimsDue = false;
        if (!(await resumeClaims())) return stopped();
      }
      // Re-embed alone first: once its pool drains, or its share is spent with
      // a claim pass's work waiting (SMD-4384), or while its provider
      // does not answer — the embedding endpoint can be down while chat
      // serves — it stops after the thought in hand and the claim passes
      // start, or go on from their turn gate, as they would have; it tries
      // again at its next turn (below) or the next period. But a
      // wait mid-pass on an outage that made the thought in hand a suspect is
      // left running, up to REEMBED_THOUGHT_WAIT from its start and while the
      // period's isolation stays under REEMBED_THOUGHT_PERIOD (SMD-4254): the
      // provider back, the run retries the outage's suspects one at a time and
      // fails the thought that crashes it at its third outage alone, where a
      // set-down forgot them and the thought crashed every period's first claim.
      // The cap counts the isolation from its first wait's start, the retries
      // between its waits included, and sets re-embed down between waits too
      // (review pass 2), each on re-embed's clock, which a pause stops (review
      // pass 3); such an outage met while the back-off runs sets it down at
      // once, and a set-down at a limit or backed off moves the outage's
      // suspects behind the pool.
      if (reembedding) {
        const rp = await reading(reembedPool);
        if (rp === null) return stopped();
        const waits = waitingAtStart.has("reembed") || waitingMidPass.has("reembed");
        const thoughtWait = waitingMidPass.has("reembed") && !waitingAtStart.has("reembed") ? reembedThoughtWait : null;
        const wall = Date.now();
        const now = reembedClock(wall);
        const pastBound = thoughtWait !== null && now - thoughtWait.since >= REEMBED_THOUGHT_WAIT;
        const pastPeriod = reembedIsolation !== null && isolatedMs(now) >= REEMBED_THOUGHT_PERIOD;
        const backingOff = thoughtWait !== null && reembedBackoff.skipping(wall);
        const leftWaiting = thoughtWait !== null && !pastBound && !pastPeriod && !backingOff;
        if (leftWaiting && !thoughtWait.said) {
          thoughtWait.said = true;
          out(`  re-embed waits for its provider after an outage that made the thought in hand a suspect — left running up to ${REEMBED_THOUGHT_WAIT / 1000} s from the wait's start and ${REEMBED_THOUGHT_PERIOD / 1000} s of isolation this period, its waits and the retries between them (${Math.round(thoughtWait.earlier / 1000)} s before this wait), its provider probed every ${REEMBED_THOUGHT_PROBE / 1000} s, so once it answers the outage's suspects are retried one at a time`);
        }
        // Past the cap between waits: a retry's call or its blame probe in hand, which a provider that hangs holds to
        // OB1_LLM_TIMEOUT each.
        const capBetween = pastPeriod && !waits;
        // Its share of the period spent (SMD-4384): on re-embed's clock from its start, its isolation not counted, and
        // never mid-isolation, which its own limits end; it gives way after the thought in hand — and only to a claim
        // pass with a claim pending or in hand, one index read a pass (review pass 1: on a brain with nothing else to
        // do, a model switch's backlog stopped every share for nothing, each round starting the claim passes, their
        // probes, the period's end reads and the next period's sweep and re-embed start).
        // Or caught up (review pass 2, the maintainer's choice): nothing pending or in hand, only thoughts its follower
        // has yet to pool, once it has run a turn floor — so under an inflow it hands over at its next pooling, not
        // after the whole share. The claim passes' work besides their claims read too, at most once a turn floor.
        const turnMs = now - reembedFrom - isolatedMs(now);
        const caughtUp = rp.pending + rp.claimed === 0;
        const shareDue = REEMBED_SHARE > 0 && !drained(rp) && !waits && reembedIsolation === null && (turnMs >= REEMBED_SHARE || (caughtUp && turnMs >= TURN_FLOOR));
        const others = shareDue ? await reading(async () => (await claimsWork()) || (await claimsUnpooled())) : false;
        if (others === null) return stopped();
        const shareSpent = shareDue && others;
        if (drained(rp) || (waits && !leftWaiting) || capBetween || shareSpent) {
          // The call or probe in hand aborted first, so the set-down does not wait out its timeout (review pass 2), and
          // said aborted only when one was (review pass 3: said with nothing in hand).
          const aborted = capBetween ? (running.find((r) => r.name === "reembed")?.abortInHand?.(0) ?? 0) : 0;
          /** A set-down at a limit or backed off: the outage's suspects go behind the pool (review pass 3). */
          let behind = false;
          if (drained(rp)) {
            out("  re-embed drained — extracting");
            // What an earlier turn's share, or a set-down a later turn retried, left is re-embedded (SMD-4384 review pass 2).
            shareLeft = false;
            reembedLeft = false;
            reembedBackoff.reset();
            sayAside();
            await sayOutcome();
          } else if (backingOff) {
            behind = true;
            reembedSkipped = true;
            out(`  re-embed's provider stopped answering after an outage that made the thought in hand a suspect, while re-embed backs off from a try's wait on such an outage that ended at a limit — set down at once, backing off: ${Math.max(0, Math.ceil(((reembedBackoff.until ?? wall) - wall) / 1000))} s more, then the first such outage is waited out once more`);
          } else if (thoughtWait !== null || capBetween) {
            // Which limit it passed, the wait's before the period's (SMD-4254); a try ended at a limit backs off, unless a
            // suspect of its isolation was recorded failed alone — the outage that thought leaves (review pass 3).
            behind = true;
            const window = reembedBackoff.windowMs;
            const backs = !reembedBlamed && reembedBackoff.limited(wall);
            out(`${pastBound
              ? `  re-embed's provider has not answered in ${REEMBED_THOUGHT_WAIT / 1000} s from the wait's start, after an outage that made the thought in hand a suspect — set down as at any outage`
              : `  re-embed has spent ${REEMBED_THOUGHT_PERIOD / 1000} s this period isolating outages that made the thought in hand a suspect, its waits and the retries between them — set down as at any outage${capBetween ? (aborted > 0 ? ", a retry's call or probe in hand aborted, its thought set back in the queue" : ", between its waits") : ""}`}; ${backs
              ? `backing off: such an outage met in the next ${Math.round(window / 1000)} s sets re-embed down at once`
              : reembedBlamed ? "not backing off: a suspect was recorded failed alone in this isolation" : "backing off already"}`);
          } else if (shareSpent) {
            // Its pool left, as at a set-down (a one-shot run exits 1), but nothing set down: the next idle poll reads
            // the pools whole — no poll between reads re-embed's claims — so, should the claim passes drain before
            // re-embed's next turn in this period (below), the next period begins once they do, re-embed first again
            // (SMD-4384); by a read of its own, not the rescan's, whose clock and
            // re-arm of a set-down pass it leaves be (review pass 1). An outage met as it stops — a wait begun after
            // this poll's reads — leaves its suspects behind the pool, not at its front (review pass 1).
            shareLeft = true;
            wholeNext = true;
            behind = true;
            const isolated = isolatedMs(now);
            out(turnMs >= REEMBED_SHARE
              ? `  re-embed has had its share — ${REEMBED_SHARE / 1000} s alone${isolated > 0 ? `, besides ${Math.round(isolated / 1000)} s isolating outages` : ""} — ${rp.pending + rp.claimed + rp.unpooled} thought(s) left for its next turn, once the claim passes have had theirs or drained — extracting`
              : `  re-embed has caught up — ${Math.round(turnMs / 1000)} s alone — ${rp.unpooled} thought(s) not yet in its pool left for its next turn, once the claim passes have had theirs or drained — extracting`);
          }
          if (await endReembed()) return stopped();
          endIsolation();
          // The outage's suspects behind the pool, the crashing thought among them: at its front, every period's first
          // claim crashed the provider again (review pass 3).
          if (behind) {
            const moved = await suspectsBehind();
            if (moved > 0) out(`  ${moved} suspect(s) of the outage moved behind re-embed's pool — its next turn re-embeds the backlog before claiming them again`);
          }
          if (!drained(rp) && !shareSpent && reembedDown === null && reembedAside === null) await setReembedDown("outage");
          reembedding = false;
          if (!(await resumeClaims())) return stopped();
        }
        await sleepUnless(POLL * 1000, wake);
        continue;
      }
      // The claim passes' turn (SMD-4384 review pass 1, the maintainer's choice of 2026-11-19: alternate turns). Under a
      // steady inflow their pools never drain either — extraction's follower pools every 15 s too — so the period never
      // ended, and re-embed, once it had given way, waited for the inflow to stop (review pass 1's run: vectors 131-202
      // s late over a 5-minute inflow, main 15 s). Once they have run the share on re-embed's clock with re-embed's
      // pool not drained — read at most once a turn floor, once a share past a whole turn — they wait at their turn
      // gate between thoughts, windows and pairs, as at a live write's pause, and re-embed runs alone again in the
      // same period, for its share at most;
      // then they go on (review pass 2: the first cut ended the period, soft-stopping them with calls in hand, which
      // then ran under a stopping run's rules — a timeout recorded against its thought, not probed — and consolidation
      // had to join again each turn).
      //
      // Caught up too (review pass 2, the maintainer's choice): none of this run's claims in hand and none pending since
      // before the last turn floor (claimsBehind), once they have run a turn floor. And a re-embed set down in the
      // period for an outage — its provider not answering at a turn's start — is tried again at their whole turn's
      // end, as a period's start would (review pass 2's run: a set-down at a turn's start held the vectors until the
      // inflow stopped, the period never ending); not while SMD-4254's back-off sets such an outage down at once, which
      // would claim the crashing thought again each turn, and no other kind — a key, credit, the egress policy, the
      // tables, a refusal mid-pass — which the next period or rescan tries, as before (review pass 3, cold read: each
      // was tried again every turn). Not one set aside, nor one a statement holds.
      const retryable = reembedDown === null || (reembedDown === "outage" && !reembedBackoff.skipping(Date.now()));
      if (REEMBED_SHARE > 0 && claimsFrom !== null && reembedThisPeriod && reembedAside === null && !statementHeld.has("reembed") && retryable) {
        const at = reembedClock();
        const ran = at - claimsFrom;
        if (ran >= TURN_FLOOR && at >= turnReadAt) {
          const full = ran >= REEMBED_SHARE;
          // A set-down re-embed is tried again at a whole turn's end only: its start's probe at most once a share.
          const caught = full ? true : reembedDown !== null ? false : await reading(async () => !(await claimsBehind()));
          if (caught === null) return stopped();
          if (full || caught) {
            const rp = await reading(reembedPool);
            if (rp === null) return stopped();
            if (!drained(rp)) {
              if (reembedDown !== null) {
                out(`  re-embed, set down earlier in this period (${reembedDown}), is tried again at the claim passes' turn's end`);
                reembedDown = null;
                if (words.reembed !== undefined) delete words.reembed;
                sayAside();
              }
              out(full
                ? `  the claim passes have had their turn — ${REEMBED_SHARE / 1000} s — with ${rp.pending + rp.claimed + rp.unpooled} thought(s) waiting for re-embed: they wait between thoughts while re-embed runs alone again`
                : `  the claim passes have caught up — ${Math.round(ran / 1000)} s — with ${rp.pending + rp.claimed + rp.unpooled} thought(s) waiting for re-embed: they wait between thoughts while re-embed runs alone again`);
              turnGate.close();
              reembedTurn();
              await sleepUnless(POLL * 1000, wake);
              continue;
            }
            // Its pool drained: nothing a share left (review pass 3, walkthrough); read again in a turn floor, or a
            // share past a whole turn, where it was read every floor for the rest of the period (review pass 3, cold read).
            shareLeft = false;
            turnReadAt = at + (full ? REEMBED_SHARE : TURN_FLOOR);
          }
        }
      }
      // The pools decide when consolidation joins, when extraction resumes
      // after it, and when one period is done — so a --follow consolidating
      // with extraction running reads none: the extraction pool's count is a
      // scan of every thought. (The subject sweep's wait after a join on the
      // backlog reads extraction's claims a poll, below, and the pool whole only
      // once they are empty: SMD-4468.)
      if (parked) {
        // A consolidation a statement held while extraction was parked drains
        // nothing: extraction resumes at once (N9; review pass 1 of PR 1c-4b).
        const coHeld = statementHeld.has("consolidate");
        const co = coHeld ? undefined : await reading(() => poolOf(sql, "consolidate", JOBS.consolidate));
        if (co === null) return stopped();
        if (co === undefined || drained(co)) {
          // Captures made while it was set aside (a sync write pauses nothing)
          // go ahead of the stalled thoughts, as the period's own did (review
          // pass 6: one waited out the stuck window first).
          await stoppedLast();
          // A stop that landed during the move: no pass starts after it (review pass 1).
          if (stopping) return stopped();
          parked = false;
          if (!statementHeld.has("extract")) {
            out(`  consolidation ${coHeld ? "held until a restart" : "drained"} — extracting${coHeld ? "" : " beside it"}, the stalled thought(s) last`);
            start("extract");
          } else if (coHeld && !laterRuns()) {
            // Both held: said as such, not read as drained at the next poll (review pass 2 of PR 1c-4b); the subject
            // sweep's turn first, the drain's end its (SMD-3306 PR 6b-2).
            out("  every pass with work is held until a restart — the period ends");
            await stopPasses(false);
            return "done";
          }
        } else if (judgeWaits() && reorders && Date.now() - restartedAt >= restartEvery && !statementHeld.has("extract")) {
          const ex = await reading(() => extractPool(true));
          if (ex === null) return stopped();
          // Only where the stalled thoughts can be told and moved behind the
          // newer work: otherwise one is claimed first, set aside at the next
          // poll, and let out again a minute on (review pass 1).
          if (ex.stalledRead && newerWork(ex) > 0 && (reorders = await stoppedLast())) {
            if (stopping) return stopped();
            out(`  consolidation waits for its provider — extracting the ${newerWork(ex)} newer thought(s) meanwhile; the stalled thought(s) wait for consolidation`);
            // One worker, so the stalled thought is not claimed beside the
            // newer work, whose call it would hold on a one-slot model (review pass 1).
            start("extract", 1);
            parked = false;
            aside = true;
            restartedAt = Date.now();
          }
        }
      } else if (aside) {
        // Let out for the newer work while the judge waits: set aside again
        // once only stalled thoughts are in hand, or nothing is left to do;
        // once the judge answers and consolidation drains, extraction stays
        // out, as after any drain.
        const ex = await reading(() => extractPool(true));
        if (ex === null) return stopped();
        // Any stalled thought this process holds, or one it can no longer tell
        // (093 gone or refused since): a lease another left is not its own,
        // and would re-park it every minute (review pass 1).
        const stalledInHand = !ex.stalledRead || ex.stalledMine > 0;
        // (Two statements: a claim reaped between them reads more stalled
        // pending than pending, so `<=`: review pass 2.)
        if (stalledInHand || (ex.mine === 0 && newerWork(ex) <= 0)) {
          out(`  extraction ${!ex.stalledRead ? "cannot tell the stalled thought(s) now" : stalledInHand ? "has reached the stalled thought(s)" : "has done the newer work"} — set aside again until consolidation drains`);
          if (await setAside()) return stopped();
          aside = false;
          parked = true;
        } else if (!judgeWaits()) {
          const co = statementHeld.has("consolidate") ? undefined : await reading(() => poolOf(sql, "consolidate", JOBS.consolidate));
          if (co === null) return stopped();
          // The let-out ran one worker: with more, it ends through the
          // set-aside once it holds nothing, so the drain's resume starts them
          // all, where it ran one for the rest of the period (review pass 2).
          // A held consolidation counts as drained (N9).
          if (co === undefined || drained(co)) {
            if (WORKERS === 1) aside = false;
            else if (ex.mine === 0) {
              if (await setAside()) return stopped();
              aside = false;
              parked = true;
            }
          }
        }
      } else if (!consolidating && statementHeld.has("extract")) {
        // Extraction held (N9): consolidation alone, or, held too, the period's end (PR 1c-4b) — but for the subject
        // sweep's turn, the drain's end its (SMD-3306 PR 6b-2).
        if (statementHeld.has("consolidate") && !laterRuns()) {
          out("  every pass with work is held until a restart — the period ends");
          await stopPasses(false);
          return "done";
        }
        if (statementHeld.has("consolidate")) out(`  extraction and consolidation are held until a restart — ${laterTurn()} alone`);
        else start("consolidate");
        consolidating = true;
      } else if (!consolidating) {
        const pools = await reading(async () => ({ extract: await extractPool(false, true) }));
        if (pools === null) return stopped();
        behindPolls = queuesBehind(pools.extract) ? behindPolls + 1 : 0;
        // What the join waits for (SMD-4468, the maintainer's choices): the thoughts captured before the period began
        // not yet extracted, a write since dated today and an edit of a thought already extracted aside — backlogCut,
        // which says why that is every neighbour of a thought captured since, and where it is not. Main's rule waited
        // for the whole pool, which 016's trigger refills between polls; under an inflow it seldom drained, so
        // consolidation joined mostly once the inflow stopped.
        if (drained(pools.extract) && statementHeld.has("consolidate") && !laterRuns()) {
          out("  the pools drained, consolidation held until a restart — the period ends");
          await stopPasses(false);
          return "done";
        } else if (drained(pools.extract)) {
          // Consolidation held, the subject sweep's turn alone (SMD-3306 PR 6b-2).
          out(statementHeld.has("consolidate") ? `  extraction drained, consolidation held until a restart — ${laterTurn()}` : "  extraction drained — consolidating beside it");
          start("consolidate");
          consolidating = true;
        } else if (pools.extract.backlogLeft === false && !statementHeld.has("consolidate")) {
          // The backlog done, today's thoughts still coming: consolidation joins; the subject sweep waits for the
          // whole pool, as before (review pass 2, the maintainer's choice: its judge calls beside consolidation's
          // slowed extraction on a model server of one slot while captures came).
          out("  extraction has done the thoughts captured before the period began — consolidating beside it while it extracts the writes since");
          start("consolidate");
          consolidating = true;
          sweepWaits = true;
        } else if (joinsPast(pools.extract) && !statementHeld.has("consolidate") && !running.some((r) => r.name === "extract" && r.settled)) {
          // (An extraction that ended by itself during the reads is the next
          // poll's to report, not the join's to swallow: review pass 6.)
          // Only thoughts no stop has gained a window on lately are left:
          // waiting for them would hold consolidation back for as long as the
          // brain keeps pausing it (SMD-2694). A newer thought judged meanwhile
          // misses its pair with one of them, as consolidate.ts's header says
          // of an unextracted neighbour. Extraction, in hand with one of them,
          // is stopped and set aside until consolidation drains (review pass
          // 5); the stop counts on the thought as a cut (101, SMD-3060).
          out(`  extraction holds only ${pools.extract.stalled} thought(s) that ${SLEEP_STALLED_JOIN} or more long hard stops in a row took with no window gained — consolidating first; extraction resumes once its pool drains`);
          if (await setAside()) return stopped();
          start("consolidate");
          consolidating = true;
          parked = true;
        } else if (behindPolls >= 2 && reorders && Date.now() - restartedAt >= restartEvery && !running.some((r) => r.name === "extract" && r.settled)) {
          // Work landed behind the stalled thought(s) in hand — a capture made
          // during the period, dated after the move at its start — and neither
          // it nor consolidation, which joins past only an all-stalled pool,
          // would move before the window in hand ends or a pause aborts it
          // (SMD-3008). Not once consolidation has joined: the stalled thought
          // has its turn then, and such a capture goes first next period. The
          // stop counts on the thought as a cut, not a stop: it stalls
          // nothing, and this one is stalled already (101, SMD-3060).
          out(`  extraction has only stalled thought(s) in hand, and ${newerWork(pools.extract)} newer thought(s) wait behind — extraction restarts, the stalled thought(s) after them`);
          if (await setAside()) return stopped();
          behindPolls = 0;
          restartedAt = Date.now();
          // The release keeps the stalled thought's date, this period's forward
          // one, so the newer work is claimed first; the move covers one dated
          // before it — a lease another process left, reclaimed with its old
          // date — and a move that fails ends the restarts, as such a thought
          // would be claimed first again (review pass 1).
          reorders = await stoppedLast();
          if (stopping) return stopped();
          start("extract");
        }
      } else {
        // The period's end (SMD-3379 PR 1c-4b, draft 5's end-of-period read):
        // the claims each poll, one index read a pass, and once none is
        // pending or in hand the pools whole — consolidation's work comes with
        // no claim row as extraction finishes a thought (029) — the passes
        // stopping once every pass with work has drained or is held. The
        // subject sweep's by the period's bound, a thought set back in the
        // period no work, and none while it is held or set down (SMD-3306 PR
        // 6b-2). Re-tag's claims, and its backlog not yet pooled, by the same
        // rule (SMD-2298 PR 4b-3): the period stays open until it has re-tagged
        // what is behind its tags, as it does for extraction's.
        const exHeld = statementHeld.has("extract");
        const coHeld = statementHeld.has("consolidate");
        const suOut = !subjectsRuns();
        const rtOut = !retagRuns();
        const bound = subjectsBound ?? undefined;
        const busy = await reading(async () => (!exHeld && (await claimsBusy("extract"))) || (!coHeld && (await claimsBusy("consolidate"))) || (!suOut && (await claimsBusy("subjects", bound, since.at)))
          || (!rtOut && (await claimsBusy("retag"))));
        if (busy === null) return stopped();
        if (!busy) {
          // The vectors' mark taken first: the pools read whole after it, the vectors come in the period are read
          // (PR 1d) — those since, the next idle poll's.
          const at = await reading(() => vectorMark(sql, WAKE_SLACK));
          if (at === null) return stopped();
          const empty = await reading(async () => (exHeld || drained(await extractPool())) && (coHeld || drained(await poolOf(sql, "consolidate", JOBS.consolidate)))
            && (suOut || drained(await subjectsPool(sql, JOBS.subjects, { bound, mineSince: since.at }))) && (rtOut || (await retagDrained())));
          if (empty === null) return stopped();
          if (empty) {
            vectorsAt = { ...at, atMs: Date.now() };
            out("  the pools drained — the period ends");
            await stopPasses(false);
            return "done";
          }
        }
      }
      // The subject sweep beside consolidation once it has joined, started once a period (SMD-3306 PR 6b-2) — once
      // extraction's whole pool has drained, or a statement holds it, where consolidation joined on the backlog alone
      // (SMD-4468 review pass 2, the maintainer's choice).
      // Its claims read first each poll while extraction works (about 50 ms at 1M claims, review pass 4); the pool
      // whole only once they are empty (review pass 3). A join past is read off the claims alone, since the trigger
      // leaves none unpooled; otherwise it starts at the drain.
      // Re-tag's start waits so too, the sweep out or not (SMD-2298 PR 4b-3).
      if (consolidating && sweepWaits && ((subjectsRuns() && sweepJob === null) || (retagRuns() && !retagStarted))) {
        if (statementHeld.has("extract")) sweepWaits = false;
        else {
          const claims = await reading(() => extractPool(true));
          if (claims === null) return stopped();
          if (joinsPast(claims)) sweepWaits = false;
          else if (claims.pending + claims.claimed === 0) {
            const ex = await reading(() => extractPool());
            if (ex === null) return stopped();
            if (drained(ex)) sweepWaits = false;
          }
        }
      }
      // Re-tag at the same point (SMD-2298 PR 4b-3).
      if (consolidating && !sweepWaits) {
        startSweep();
        startRetag();
      }
      await sleepUnless(POLL * 1000, wake);
    }
  };

  /** A follower found outside, idle or in a period: the start's refusal, now, the row ended on a failure. */
  const refuseOutside = async (): Promise<number> => {
    err(outsideLine(foreign, false));
    await endRow("failed", malformed ?? undefined);
    return 2;
  };

  // ── A migration seen (SMD-3379 PR 1c-1) ──────────────────────────────────
  // Each poll, the lock migrate.ts holds while it writes and the ledger's
  // newest name and count. The ledger moved since the start, or the lock held
  // by one backend at two polls in a row — every run takes it where 096
  // cannot take PUBLIC's grant back, and a no-op is gone by the next poll
  // (PR 1a's follow-up, review pass 3): the passes stop now — a stop on 093,
  // as the operator's second signal is, not the scheduler's cut — the row
  // ends without the held read, as the second signal's does, and the run
  // returns MIGRATION_EXIT for its supervisor to start it again at once: the
  // next process waits the migration out and reads its start again on the
  // schema it left. A read that fails is tried at the next.
  const watchEnd = new AbortController();
  let threw = false;
  const watching = (async () => {
    if (opts.dryRun) return;
    const wake = AbortSignal.any([onStop.signal, watchEnd.signal]);
    let heldAt: string | null = null;
    while (!wake.aborted) {
      await sleepUnless(POLL * 1000, wake);
      if (wake.aborted || stopping) return;
      const now = await migrationState(sql).catch(() => null);
      if (now === null || stopping || finished || threw) continue;
      const lockHeld = now.holder !== null && now.holder === heldAt;
      heldAt = now.holder;
      const why = lockHeld ? `${now.holder} holds ob1:migrate, applying migrations`
        : now.ledger !== ledgerAt ? `the migration ledger moved, ${ledgerAt} to ${now.ledger}`
        : null;
      if (why === null) continue;
      seen.migration = true;
      stopping = true;
      hardStopped = true;
      onStop.abort();
      err(`\n  ${why} — the passes stop now, their leases returned and a statement of the scheduler's waiting on a lock cancelled, and the scheduler exits ${MIGRATION_EXIT}: under the coordinator its supervisor starts it again at once, to wait the migration out and read its start again; run by hand, start it again once the migration is done`);
      const passes = [...running];
      // The hard stops first: their lease returns are not cancelled — one
      // cancelled left its lease to its TTL, 15 min (review pass 5, run).
      await Promise.all(passes.map((p) => hardStop(p))).catch(() => {});
      // Then a statement of this process's waiting on a lock — the
      // migration's, as a rule — is cancelled until the run returns: it held
      // the stop until the migration let go, and the locks its transaction
      // held deadlocked a migration that needed them (review pass 4, run).
      // The passes' writes and the scheduler's own reads alike
      // (SCHEDULER_TAG); not a wait on another of them alone. From a
      // connection of its own, untagged: the scheduler's two may be the
      // waiting ones (review pass 5).
      const canceller = openSql(url, { max: 1 });
      /** The row's end below is the scheduler's too: the loop runs past the run's return until it lands (review pass 6). */
      let rowEnded = false;
      const cancelling = (async () => {
        try {
          while (!(finished && rowEnded)) {
            await canceller`
              SELECT pg_cancel_backend(a.pid) FROM pg_stat_activity a
               WHERE a.application_name = ${SCHEDULER_TAG} AND a.wait_event_type = 'Lock'
                 AND NOT (pg_blocking_pids(a.pid) <@ ARRAY(SELECT o.pid FROM pg_stat_activity o WHERE o.application_name = ${SCHEDULER_TAG}))`.catch(() => {});
            await Bun.sleep(CANCEL_EVERY_MS);
          }
        } finally {
          await canceller.close({ timeout: 1 }).catch(() => {});
        }
      })();
      // The row ends once the passes have: "stopped" while one waited told
      // preflight to start it again (review pass 4, run).
      await Promise.allSettled(passes.map((p) => p.done));
      await stamper.end("stopped", malformed ?? undefined).catch(() => {});
      rowEnded = true;
      await cancelling;
      return;
    }
  })();

  try {
    /** Refusals in a row, reset by a period that ends without one: the next is tried on SMD-2599's outage schedule. */
    let refusals = 0;
    for (;;) {
      const since = await awaitWork();
      if (foreign.length && !stopping) return refuseOutside();
      // A stop during the last read: no pass is started for it.
      if (since === null || stopping) break;
      // A one-shot run a read found no work for: nothing to do (PR 1c-4b) — 1 when a model switch left re-embed's
      // backlog aside, as a period that sets it aside exits (review pass 3), or the subject sweep was held or set
      // down (SMD-3306 PR 6b-2).
      if (since === "none") {
        out("  idle: no work — nothing to do");
        // Said last, where it was said once at the start (review pass 1, walkthrough).
        if (subjectsLeft) err(`  exit 1: ${subjectsLeftWhy}, its line above saying why`);
        if (retagLeft) err(`  exit 1: ${retagLeftWhy}, its line above saying why`);
        return reembedLeft || shareLeft || subjectsLeft || retagLeft ? 1 : 0;
      }
      // The row says when this period began, and once it is over when it ended,
      // on the database's clock (preflight's `sleep` row, SMD-2678).
      stamper.slept?.({ from: since.at.toISOString(), to: null });
      // No yield watched once the period is over, however it ended, a throw included (SMD-4495, review pass 1).
      const r = await stamper.during(asleep(since)).finally(endYield);
      // Paused no longer once the period is over, however it ended (SMD-3379 PR 1c-3b).
      stamper.paused?.(null);
      stamper.slept?.({ from: since.at.toISOString(), to: sleptUntil.toISOString() });
      // A stop that landed while the follower was found wins, as it does idle (review pass 2).
      if (r === "outside" && !stopping) return refuseOutside();
      if (r === "outside") {
        await endRow("stopped", malformed ?? undefined);
        return FOLLOW && !hardStopped ? 0 : 130;
      }
      if (r === "stopped") {
        await endRow("stopped", malformed ?? undefined);
        return FOLLOW && !hardStopped ? 0 : 130;
      }
      if (typeof r === "object") {
        // Every period starts its passes afresh, so each meets its start's
        // refusals again. One at the start (2 before onPass: the probe, the
        // key) by a pass that got past its start in an earlier period is one a
        // restart could meet as well — a model re-pulled, a 402 cleared — and
        // under --follow it is retried, the row failed meanwhile, rather than
        // ending a scheduler nothing restarts. A pass refusing at its first
        // start, or mid-pass (the provider refusing the request itself, a key
        // refused on a real call), is the configuration's, as for a follower;
        // any other code is no refusal: each ends the run (review pass 3).
        // A refusal the pass names as one no retry mends — the worker key
        // revoked, the extraction key another run switched, the tables, the
        // egress policy — ends it too, where it was retried until a restart:
        // the environment is read once, and the registry does not unrevoke
        // (SMD-2752).
        const permanent = r.refused !== undefined && PERMANENT_REFUSALS.has(r.refused);
        if (FOLLOW && r.code === 2 && !r.started && permanent) err(refusedLine(r.pass, r.refused, "no retry mends that, so the scheduler ends"));
        // One of the kinds a retry can mend, at a pass's first start in this
        // process: the configuration's, said as such (review pass 1 of PR 3 — the
        // log had only the pass's own lines).
        else if (FOLLOW && r.code === 2 && !r.started && r.refused && !begun.has(r.pass)) err(refusedLine(r.pass, r.refused, "it had not got through its start in this process, so the scheduler ends"));
        if (!FOLLOW || r.code !== 2 || r.started || permanent || !begun.has(r.pass)) {
          // A start refusal that ends it is said on the row by its kind, so
          // preflight gives its remedy, not "start it again" (SMD-2752).
          if (r.code === 2 && !r.started && r.refused) stamper.refused?.(r.refused);
          await endRow("failed", malformed ?? undefined);
          return r.code;
        }
        words[r.pass] = "failed";
        const waitMs = outageWait(refusals++);
        // Held until its retry wait ends, on the row (SMD-3379 PR 1c-4a): when, by the database's clock — or
        // by its last read's, the query refused, so the hold still reads timed rather than an event (review pass 1).
        const nowMs = await sql`SELECT (extract(epoch FROM now()) * 1000)::bigint::text AS ms`
          .then((rows) => Number((rows as { ms: string }[])[0].ms), () => sleptUntil.getTime());
        const until = new Date(nowMs + waitMs).toISOString();
        retryHold = r.pass === "reembed" || !r.refused ? null : { pass: r.pass, why: r.refused as SleepHoldWhy, until };
        sayAside();
        await stamper.stamp("failed", malformed ?? undefined);
        err(`  ${r.pass} refused at its start, which it passed earlier in this process, so the next period tries it again in ${waitMs / 1000} s; heartbeat:sleep reads failed meanwhile`);
        // Re-stamped through the wait, at most a minute apart: a wait of up to
        // 5 min would otherwise read stale, and preflight would ask for a
        // second scheduler beside this one (review pass 2).
        for (let left = waitMs; left > 0 && !stopping; left -= everyMs) {
          await sleepUnless(Math.min(everyMs, left), onStop.signal);
          if (!stopping) {
            await sayHeld();
            await stamper.alive("failed", malformed ?? undefined);
          }
        }
        // The wait's end is the re-arm: no longer held — but a stop keeps it on the ended row, its last word (review pass 2).
        // The next poll reads the work whole: a refused consolidation's pool shows in no claim row, and would wait
        // for the rescan (review pass 1 of PR 1c-4b).
        if (!stopping) {
          retryHold = null;
          sayAside();
          lastWhole = 0;
        }
        continue;
      }
      refusals = 0;
      // A period none of whose passes stamped (each waited at its start for
      // the provider until it ended) says nothing of how they went: the row
      // keeps its last word — a retried refusal's failed included — rather
      // than read ok (SMD-2752 PR 3, review pass 3).
      if (Object.keys(words).length) await stamper.stamp(sleepOutcome(), malformed ?? undefined);
      else await stamper.alive();
      // A sweep a live write cut ends the period, not the run: the next begins once the gate is open, its work
      // read whole at once — orphans alone show in no claim row, and would wait for the rescan (PR 1c-4b).
      if (r === "woken") {
        lastWhole = 0;
        continue;
      }
      // One period, under no --follow (draft 5's §3): 0 drained; 1 when a pass ended held — re-embed set down or
      // aside, its pool left, or a statement past its timeout (review passes 1 and 3 of SMD-2679 PR 4b; N9), or the
      // subject sweep held or set down (SMD-3306 PR 6b-2).
      if (!FOLLOW) {
        if (subjectsLeft) err(`  exit 1: ${subjectsLeftWhy}, its line above saying why`);
        if (retagLeft) err(`  exit 1: ${retagLeftWhy}, its line above saying why`);
        return !reembedLeft && !shareLeft && !subjectsLeft && !retagLeft && statementHeld.size === 0 ? 0 : 1;
      }
    }
    await endRow("stopped", malformed ?? undefined);
    return FOLLOW && !hardStopped ? 0 : 130;
  } catch (e) {
    // The watcher does not act on the way down from a throw: the crash is the end (review pass 3).
    threw = true;
    // Not counted as the scheduler's cut when the watcher stopped them (review pass 2).
    await stopPasses(true, !seen.migration).catch(() => {});
    // Directly: the database may be what threw, and the held read would wait
    // out its connect timeout before the end did again (review pass 4). Not
    // over the watcher's end, on the way down from a migration (PR 1c-1).
    if (!seen.migration) await stamper.end("failed", malformed ?? undefined);
    throw e;
  } finally {
    finished = true;
    watchEnd.abort();
    // Its stop and the row's end finished before the run returns; a watcher
    // only reading is left to its read, which a database down holds for its
    // connect timeout (review pass 2).
    if (seen.migration) await watching;
    opts.signal?.removeEventListener("abort", abort);
  }
}

if (import.meta.main) {
  // A command line from before v2.0.0 (SMD-3379 PR 1c-4b): refused with what replaced the flag, not as unknown.
  const cli = commandLine("sleep.ts", FLAGS, { hints: HINTS, removed: REMOVED_FLAGS });
  const url = databaseUrl(cli.value("url"));
  const capture = cli.int("capture", { absent: DEFAULT_CAPTURE_S, min: 1, max: 86_400 });
  const abortAfter = cli.int("abort-after", { absent: DEFAULT_ABORT_AFTER_S, min: STALL_FLOOR_MS / 1000, max: 86_400 });
  const reembedShare = cli.int("reembed-share", { absent: REEMBED_SHARE_S, min: 0, max: 86_400 });
  const maxWait = cli.int("max-wait", { absent: DEFAULT_MAX_WAIT_S, min: 1, max: MAX_MAX_WAIT_S });
  const rescan = cli.int("rescan", { absent: DEFAULT_RESCAN_S, min: 60, max: 86_400 });
  const poll = cli.int("poll", { absent: DEFAULT_POLL_S, min: 1, max: MAX_POLL_S });
  const workers = cli.int("workers", { absent: 1, min: 1, max: MAX_WORKERS });
  const statementTimeout = cli.int("statement-timeout", { absent: DEFAULT_STATEMENT_TIMEOUT_S, min: 0, max: MAX_STATEMENT_TIMEOUT_S });
  const workMem = cli.int("work-mem", { absent: DEFAULT_WORK_MEM_MB, min: 1, max: MAX_MEM_MB });
  const maintenanceWorkMem = cli.int("maintenance-work-mem", { absent: DEFAULT_MAINTENANCE_WORK_MEM_MB, min: 1, max: MAX_MEM_MB });
  const dumpDir = cli.value("dump-dir");
  // Re-tag in the periods, or not (SMD-2298 PR 4b-3): on by default, the maintainer's opt-out off.
  const retagWord = cli.value("retag");
  if (retagWord !== undefined && retagWord !== "on" && retagWord !== "off") {
    console.error(`--retag takes on or off, not ${JSON.stringify(retagWord)}\n${flagList(FLAGS, HINTS)}`);
    process.exit(2);
  }
  // Background calls held to their share, once for the process (SMD-3379 PR 2b-1): a local model server's by default (PR 2b-2b), OB1_BACKGROUND_SLOTS' own, or none under `off`;
  // consolidation's first in a share, and a call queued --max-wait first at the next turn whatever its pass, after older ones that go first (PR 2c-2).
  const slots = installBackgroundSlots({ url, raw: process.env.OB1_BACKGROUND_SLOTS, modelSlots: process.env.OB1_MODEL_SLOTS, maxWaitS: maxWait });
  const sql = openSql(url, { max: 2, session: schedulerSession({ workMem, maintenanceWorkMem }) });
  let uninstall = () => {};
  await closeThenExit(sql, async () => {
    return run({
      sql, url, capture, abortAfter, reembedShare, rescan, poll, workers, statementTimeout, workMem, maintenanceWorkMem,
      // The order said only where the hook is in: under `off` there is none (review pass 3).
      ...(slots.installed ? { maxWait } : {}),
      // The yield's cap is --max-wait's under `off` too (review pass 1).
      yieldCapMs: maxWait * 1000,
      ...(dumpDir === undefined ? {} : { dumpDir }),
      ...(retagWord === "off" ? { retag: false } : {}),
      follow: cli.has("follow"),
      dryRun: cli.has("dry-run"),
      onPass: (stop) => { uninstall = stopOnSignals(stop); },
    }).finally(() => uninstall());
  });
}
