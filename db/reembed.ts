#!/usr/bin/env bun
/**
 * reembed.ts — re-embed every thought, in parallel, and resume where it stopped.
 *
 * The consumer that migration 015 exists for. Changing the embedding model has
 * always meant re-embedding every row — db/config.mjs says so, preflight refuses
 * a model that disagrees with the one ob1_config recorded — and until now there
 * was nothing to do it with but a script written for the occasion. This is that
 * script, kept: it walks the corpus through the claim table so several workers
 * divide the rows without overlap, a worker that dies leaves leases that expire
 * back into the pool, and a run that stops halfway is finished by running it
 * again.
 *
 * It re-embeds exactly as a capture would. The vectors come from
 * server-portable/embed.ts — the same chunking, the same blurb rule, the same
 * prompt template, the same whole-content-then-head-window fallback the server
 * uses — and the write goes through update_thought, which replaces the chunk
 * rows wholesale as an edit does. So it is also the backfill three earlier
 * changes deferred to SMD-946 by name: a long thought captured before change 27
 * gets the whole-content vector instead of its head window, and a corpus
 * captured under one OB1_CHUNK_CONTEXT setting is brought to the current one.
 *
 *   bun db/reembed.ts --url postgres://…                  # run, or resume
 *   bun db/reembed.ts --url … --status                    # where the pass stands
 *   bun db/reembed.ts --url … --dry-run                   # what a run would do; writes nothing
 *   bun db/reembed.ts --url … --switch-model              # required when the model differs from ob1_config
 *   bun db/reembed.ts --url … --job reembed:x@1024:ctx    # a backfill under the same model (the reembed: prefix is required — see "What preflight sees")
 *   bun db/reembed.ts --url … --retry-failed              # put this job's failed rows back in the pool first
 *   bun db/reembed.ts --url … --retry-fallbacks           # …and the rows stored with a head window (see Failure policy)
 *   bun db/reembed.ts --url … --accept-failed <thought-id…>   # a row the provider refuses permanently keeps its vector, and the row says so (see Saying "I know")
 *   bun db/reembed.ts --url … --accept-failed --all           # …every failed row under the job — said explicitly, since it hides an outage as well
 *   bun db/reembed.ts --url … --retire reembed:B@1024         # remove the record of a superseded pass (a switch abandoned or reverted)
 *   bun db/reembed.ts --url … --follow [SECONDS]              # then poll every SECONDS (15 bare), pooling again at each, until a signal (exit 0) — see Following
 *   await run({ url, dryRun: true })                          # a dry run, in-process: import { run } from "./reembed.ts" (SMD-2304)
 *   --workers N (2; at most 2147483647: a connection each and a spare, Bun's pool max of 2^31)   --batch N (8; at most 2147483647, claim_thoughts' int)   --ttl SECONDS (900)   --heartbeat SECONDS (60, or a third of the lease when that is shorter; at least 1, and the lease must cover two)
 *
 * ── Following (SMD-2679) ────────────────────────────────────────────────────
 * --follow polls after the pass, as extract-entities.ts's and consolidate.ts's
 * do, so the sleep scheduler runs re-embed (PR 4b: db/sleep.ts, which reads
 * reembedBacklog, below, to start it only with work). A follower's writes are
 * marked background (actor_context.background), as the vector mender's are, so
 * the scheduler it runs under does not wake on them. Each poll pools again —
 * no trigger feeds this pool, as 016's feeds extraction's: the data rule and
 * the rows not at the target, or every thought under a backfill key (a
 * follower may take one, and records a model where none is recorded, as a run
 * does); the record, the start-over and the --retry-* flags are the first
 * pool's. A follower never switches the model: --switch-model, --retire and
 * --accept-failed are refused beside it, a configured model other than the one
 * ob1_config records is the start's refusal of kind `model-switch` (permanent:
 * a retry reads the same record), and the record moving under a running
 * follower ends it so, exit 2, read at each poll and before each worker's
 * batch (SMD-2679 PR 4b) — the batches in hand meanwhile may write its
 * model's vectors over the new pass's, which the new model's data rule
 * returns to its pool. A follower of its own (no caller's stamper) whose
 * heartbeat key no reader takes — a model name or --job outside a model
 * name's alphabet, or too long for the key — is refused as usage, exit 2,
 * writing no row (SMD-4626): neither the scheduler nor preflight would see
 * it, and the scheduler would run beside it; a one-shot run writes no row
 * (SMD-3486). A poll costs a scan of thoughts (the rows not at the target)
 * and of the job's succeeded rows (the data rule), as consolidate.ts's poll
 * costs its pool's scan.
 * Outages are waited out as the claim workers' are (worker-bootstrap.ts,
 * SMD-2679 PR 4a-2b). The database gone at the start's reads, the first pool
 * or a poll is checked after 5 s and then twice as long each time, up to
 * 5 min, the poll running again once it answers; a stop meanwhile exits 130
 * at the start from run() (STOPPED_EARLY; the CLI, its handlers not yet
 * installed, is ended by the signal: 130 on SIGINT, 143 on SIGTERM) and 0 at
 * a poll, the counts unread and the row left as it was, read stale once it
 * is. The provider not answering at the start is waited for after the
 * start's other checks, before the row exists (said on a caller's row; a
 * model not served there is the start's refusal, `model`). Mid-pass, whose
 * each thought's error is: a database error's, followClassify's; a provider
 * error's, worker-bootstrap.ts's `fault`, as extract's and consolidate's are
 * (SMD-2636 PR 3b). The thought's — recorded failed — when it names the
 * thought (its length, the egress gate, its data, or any database error not
 * named below — a guard, an invariant), when the provider answers the probe's
 * constant text right after a call that met a deadline with no answer, or a
 * 4xx or redirect no rule reads (a content filter's 400), or as a suspect
 * blamed alone (below). The probe out too
 * is an outage, the thought a suspect. The database's state: it waits (the database gone:
 * the worker stops, recording nothing), a moment's (a deadlock, a lock,
 * resources, a read-only transaction: the thought back unrecorded; at a pool, that pool deferred to
 * the next poll, the first's lines said when it runs), or the end (a
 * privilege, a function gone, a statement cancelled or past its
 * statement_timeout: the
 * follower ends, its row failed — at a claim, the write or a poll alike). Or
 * the provider's: an outage, the thought back in the pool unrecorded and the
 * row waiting mid-pass while the follower probes, under the subject of the
 * thought that began it when the egress gate refuses the probe's own.
 * Each says the provider "is not answering". Backpressure (429, 503, the
 * model loading) makes no suspect; any other 5xx, a 408 or no connection
 * makes the thought in hand one. After the outage the suspects are retried
 * one at a time, one worker, each handed back at the pool's front (SMD-2641
 * PR 2): one that fails again alone is recorded failed as its own when a
 * probe made at once answers, or at its third outage alone with none
 * answering.
 * No pauses come first, as extract's do; an outage that begins again within
 * a minute and a poll interval of the probe answering, no thought settled
 * since, carries on the last one's schedule, so a limit the probe passes and
 * no row gets past waits longer each time, up to 5 min. The probe refused
 * — or a probe in a wait answered with a refusal, a key revoked meanwhile —
 * is the request's, and so is a 402 saying the call asks more than the
 * account affords: every worker stops, nothing is marked failed and the
 * follower ends refused `provider`, exit 2. Any other error at the first pool
 * rejects run() — the CLI exits 1 — as extract-entities.ts's start does. At
 * a claim only the end ends the follower, anything else stopping that worker;
 * at a pool, where no thought is in hand, the thought's verdict is a moment's
 * — it costs the poll — and the provider's or the probe's ends it. Not
 * here: a long thought whose whole-content call meets an outage while its
 * windows answer keeps the head window and is recorded failed, retryable, as
 * a one-shot run records it, and so is one whose context windows met a chat
 * outage; a follower does not retry them (--retry-failed does). A hard quota
 * answered as a 429 is waited on, probed every 5 min, not refused. Its own
 * heartbeat row is `heartbeat:reembed:<model>@<dim>` (db/pass-stamp.ts),
 * ended with the kind on a refusal. A signal stops it after the thought in hand, exit 0; the hard
 * stop exits 130. run() takes the scheduler's options as the claim workers'
 * do: `check`, `onStart`, `stamper`, `banner`, `summary` and `session`.
 *
 * The model, width and provider come from the same variables the server reads —
 * OB1_EMBEDDING_MODEL, OB1_EMBEDDING_DIM, OB1_EMBEDDING_DIMENSIONS,
 * OB1_LLM_BASE_URL, OB1_LLM_API_KEY, OB1_CHAT_BASE_URL, OB1_CHAT_API_KEY (the
 * blurbs are chat calls), OB1_LLM_TIMEOUT, OB1_CHUNK_TOKENS,
 * OB1_CHUNK_OVERLAP, OB1_CHUNK_CONTEXT, OB1_METADATA_MODEL — resolved by the
 * same function.
 *
 * ── Changing model: what this does and does not cover ──────────────────────
 * SAME WIDTH ONLY. `thoughts.embedding` is vector(N) and N is baked into the
 * column, the chunk column, the HNSW indexes and the function signatures. This
 * tool refuses a configured width that differs from the column's, because a
 * width change is a schema migration that does not exist yet, not a re-embed.
 *
 * When the configured model differs from the one ob1_config records, the run
 * needs --switch-model, and the FIRST thing it does is record the new model in
 * ob1_config. From that moment preflight accepts a server configured for the
 * new model, and the server should be switched. Until the pass finishes,
 * searches mix vectors from two models, and rank accordingly. That is inherent
 * to changing model on a live corpus; the alternative, stopping the server for
 * the duration, is the operator's call. `--status` says how far along the pass
 * is, and so does preflight (below).
 *
 * ── The row says which model it is at (migration 021) ───────────────────────
 * Every vector carries the model that produced it, `thoughts.embedding_model`,
 * written by the same statement as the vector: the server's from its
 * configuration, this tool's from OB1_EMBEDDING_MODEL, passed to update_thought
 * as its eighth argument. NULL is a vector of unknown model — a row from before
 * 021 that no finished pass vouched for (021 labels the rows it has evidence
 * for), a raw INSERT, a capture from an older server — and counts as not at any
 * model; so does a row with no vector, whatever its label says. Under the
 * model's own key (`reembed:<model>@<dim>`, the default; poolModelFor in
 * pass-keys.mjs is the rule, shared with preflight) the pool is built from that
 * fact rather than from every thought: enqueue_thoughts is given the ids
 * not at the target, so a thought already at it with no row under the key is
 * finished and is never re-embedded "harmlessly" (one provider call each), and
 * "not yet in the pool" in the counts below means exactly what a run would add.
 * A --job key is a BACKFILL — a pass whose reason is not the model (a chunk
 * setting flipped, a suffix of the operator's) — and pools every thought under
 * its key, as every pass did before 021. The unlabelled rows a pool holds are
 * counted before a run: re-embedding is what labels a row nothing vouched for,
 * and on a brain that never ran a pass through 015 that is the whole corpus,
 * once. And on EVERY run, under any key, a succeeded row under this job whose
 * thought is not at the target returns to the pool — the row says done, the
 * thought says otherwise, and the data wins. Under a backfill key that means a
 * label naming another model, or no vector: an unlabelled row is left to its
 * finished row there, since 021 could label nothing from a key naming no
 * model and the first run after upgrading would otherwise return the corpus. That is what finds a thought captured or edited by a
 * server still on the old model, before or after the pass finished: until 021
 * such a row had the old vector and either no claim row or a finished one, and
 * the run could only say at its end that some rows were captured meanwhile
 * "and nothing here can tell". Failed rows are not returned by the data rule
 * (they are terminal until --retry-failed — see Failure policy) and a row
 * succeeded with a caveat is at the target (the head window is the target
 * model's vector), so neither is touched; nor is a row the operator ACCEPTED
 * (--accept-failed — see "Saying I know"), whose thought is not at the target
 * by decision, while nothing has written the thought since. `--status` and a
 * run print the corpus by model. A run requires 021: it writes the eighth argument and reads the
 * column; --status and --dry-run answer on an older schema and say so.
 *
 * That record and the pool are written in ONE transaction — the ob1_config row,
 * the rows the data rule and --retry-failed and --retry-fallbacks return, and
 * enqueue_thoughts — so a run that dies between them leaves either both or
 * neither: never a database whose record names the new model with no pool to
 * say the corpus is not at it, which nothing could tell from a fresh install
 * (SMD-1024). And a model change STARTS THIS PASS OVER: the key names the
 * target, and when the recorded model has just become that target the corpus
 * is not at it, whatever an earlier pass under the key recorded — switching
 * back to a model used before otherwise found every thought's terminal row
 * under the key, enqueued nothing, and reported nothing to do while every
 * vector was the other model's. Every FAILED row, and every lease that has
 * expired with no live holder, under THIS job returns to the pool, as if never
 * tried; a lease still running is left to its holder; the succeeded rows are
 * the data rule's — returned when, and only when, their thought is not at the
 * target, so a row already re-embedded to it is not re-embedded again on a
 * switch back (since 021; before it every terminal row returned, since nothing
 * said which rows were at the model). Under a BACKFILL key every terminal row
 * still returns on a model change, as before 021: that key's data rule trusts
 * a finished row whatever its label (021 could label nothing from a key naming
 * no model), so nothing else would re-embed a corpus whose history is under
 * `reembed:nightly` when the model changes (fourth review pass). --retry-failed
 * is therefore subsumed by a model change and --retry-fallbacks is not: a
 * caveat row is neither failed nor a lease, and is returned only when asked
 * for, on any run. Other keys of the same model are left as they
 * are: their rows are the record of their own passes, and once this pass has
 * finished the corpus is at the model again, which is what a finished row
 * under them says — returning them too would only demand a second pass over a
 * corpus already at the model (second review pass). The same start-over
 * happens when ob1_config records no model at all: nothing then says what the
 * corpus is at. A record moved by hand — an UPDATE on ob1_config around this
 * tool — is not a model change this tool can see, and does not start anything
 * over.
 *
 * A --job key that names a model or width (`reembed:<model>@<dim>[:suffix]`)
 * must name the configured one: a run under `reembed:B@d` with the shell set to
 * A would write A's vectors and record them as B's, and is refused — by a run,
 * and by --dry-run as the refusal it would make; --status reads and answers,
 * so the key preflight reports can be inspected from any shell. A reembed:
 * key of another shape cannot be judged and is accepted; a key without the
 * prefix is refused in every mode (see "What preflight sees").
 *
 * ── What preflight sees ─────────────────────────────────────────────────────
 * A pass is UNFINISHED while any row under its key is pending, still leased or
 * failed — the rule is passUnfinished() in pass-keys.mjs, shared with
 * preflight/schema/passes.ts, which reads the claim table on every start and
 * warns, in the counts printed here (formatPassCounts, the other shared
 * definition), for every unfinished key that starts with `reembed:`. The
 * record of the pass is the claim table and nothing else: no marker to clear,
 * so two processes finishing together or an operator clearing rows by hand
 * cannot leave a stale one. Succeeded rows with a caveat are finished; thoughts
 * with no row under the key and not at the key's model are reported as detail
 * while a pass is unfinished, and are what the next run adds. The rows' own
 * labels are preflight's `vector models` check, beside the claim counts: a
 * vector at another model is a warning whether or not any claim row says so.
 * --status and the end of a run say when preflight will warn, so the two never
 * disagree. Preflight attributes a pass to this tool by the reembed: prefix
 * (extraction keys are excluded on purpose — 016's trigger keeps that pool
 * fed), and a --job key without it is REFUSED, in every mode — a run,
 * --retry-failed, --retry-fallbacks, --accept-failed, --retire, --status and
 * --dry-run alike — in the shape --retire's refusal takes, exit 2, before the
 * client opens and so before anything is written (SMD-1311). Every reader and
 * writer here is scoped to the key alone, so another tool's key would have
 * --retry-fallbacks clear the notes on that tool's succeeded rows and the run
 * pool every thought under it. Until SMD-1311 such a key was accepted with a
 * warning, to keep rows under an existing bare key reachable; no brain held a
 * re-embed pool under one.
 *
 * ── What the audit log sees ─────────────────────────────────────────────────
 * Nothing, for a row that already had a vector. update_thought fires 008's
 * trigger, and that trigger diffs the embedding's PRESENCE rather than its
 * value — a vector replaced by another vector is `{}` and `{}` is not an event
 * — so a full re-embed does not double thought_audit. A row that had NO vector
 * (the 2-argument fallback's shape) gains one and is audited as such, with this
 * tool as the actor. The per-thought record of the pass is the claim row.
 * db/test-live.ts [9] asserts both counts.
 *
 * Since migration 060 (SMD-2116) a re-embedded row's `updated_at` does NOT
 * move: a vector onto a row that has one is a projection refresh inside
 * update_thought — no event, no stamp — so a client holding an
 * `if_unchanged_since` from before the pass is not told STALE_READ for it.
 * (Until 060 every re-embedded row's stamp moved, because the row was
 * updated, and the client refetched once.) The stale-read guard, the chunk
 * rewrite and 018's duplicate reports are why this tool still calls
 * update_thought rather than the refresh function directly.
 *
 * ── Duplicates from before the fingerprint ──────────────────────────────────
 * Migration 003 added content_fingerprint without a backfill, so a brain that
 * predates it can hold two rows that normalise to the same text, both with
 * NULL fingerprints; a load that inserted into `thoughts` directly leaves the
 * same state. Re-embedding the first of such a pair gives it a fingerprint,
 * and until migration 018 update_thought then refused the second's own text as
 * DUPLICATE_CONTENT — failed, exit 1, and --retry-failed reproduced it for
 * ever (SMD-1022). 018 accepts an edit whose text normalises to what the row
 * holds, leaves that row's fingerprint NULL so the unique index is never
 * violated, and names the other row in its result. A run requires 018 (the
 * read-only --status and --dry-run do not), says per row when it found a pair,
 * and prints every group of thoughts sharing one normalised text at the end
 * and under --status — one query over the corpus hashing only the rows without
 * a fingerprint, so it stays cheap for a probe that is asked repeatedly (it
 * needs 016's function and says so on an older schema). --dry-run reports the
 * 018 refusal a run would make instead of the worker plan. Whether a pair should be one thought is the
 * operator's call; nothing is written to the claim row about it. 018's lock
 * serialised edits only until migration 033: a capture of the same text
 * committing while a worker fingerprinted a legacy row raised the unique
 * violation, which landed as a failed claim naming the constraint for
 * --retry-failed to resolve; since 033 upsert_thought takes the same lock, so
 * the worker waits for the capture and is told duplicate_of instead. Since
 * migration 023 the corpus is fingerprinted once at upgrade — every legacy
 * singleton, and the oldest of each group (created_at, then id) — so a pass
 * finds NULL/fingerprinted pairs, and a NULL/NULL pair is a load that inserted
 * into `thoughts` directly since, or twins a stale holder blocked; `SELECT
 * backfill_content_fingerprints()` settles the first kind the same way, and
 * preflight's `fingerprint backfill` says when.
 * The list marks the row holding the key, and a holder whose key is stale as
 * such. Stop a pass before applying 023: its workers would wait on the table
 * lock and their leases expire.
 *
 * ── Failure policy ──────────────────────────────────────────────────────────
 * A thought the provider cannot embed is marked failed with the error and the
 * pass continues; the run exits 1 if any row is failed, still leased or still
 * pending at the end, and says which. Failed rows are terminal — a re-run does
 * not retry them — until --retry-failed returns them to the pool. A thought
 * edited between the claim and the write is re-read and re-embedded
 * (update_thought's if_unchanged_since guard reports the race rather than
 * letting the stale vector win); one deleted mid-pass is skipped, its claim row
 * gone with it.
 *
 * Whatever was embedded is always written before the outcome is decided, since
 * under --switch-model the vector already in the row is another model's. Then:
 * a long thought whose whole-content call failed transiently (429, 5xx, a lost
 * connection, the timeout) has its head window stored and its claim marked
 * failed, so --retry-failed tries the whole content again; a window whose blurb
 * failed under OB1_CHUNK_CONTEXT=on is stored bare and the claim marked failed.
 *
 * ── The head window, recorded ───────────────────────────────────────────────
 * A long thought the provider REFUSED to embed whole (a 413, or a 400 whose own
 * words name the length — hosted APIs refuse over-length input where Ollama
 * truncates it; a 400 that says nothing about length is not known to be about
 * this input and is treated as transient) has the head window's
 * vector stored, as a capture would have stored it, and its claim is succeeded:
 * the write happened and that vector is the provider's final answer. It is not
 * silent. The claim row's last_error carries the caveat, and the rule is
 * general: A SUCCEEDED ROW'S last_error, WHEN SET, IS WHAT THE WORKER COULD
 * NOT DO — the write stands, and this is what it fell short of. --status and
 * the end of a run count and list them; --retry-fallbacks returns them to the
 * pool, for the day the provider or its input limit changes (against the same
 * provider each is refused again and re-recorded, harmless). Until SMD-1021
 * such a row was indistinguishable from any other succeeded row, one line in a
 * summary was the only trace, and a terminal claim meant no re-run would ever
 * look at it again.
 *
 * For that to be a fact about THE ROW, the pass asks every long thought itself:
 * its embedder does not remember a refusal the way the server's does (one
 * probe per process on the interactive path), because a 413 is about that
 * input's length and a shorter long thought may well be accepted. One refused
 * round trip per long row, answered before any embedding is computed.
 *
 * Every provider call is bounded by OB1_LLM_TIMEOUT (120 s by default). A call
 * that never returns fails the row with the timeout named — or, on the
 * whole-content call, falls back as transient — instead of parking the worker
 * until the second signal. The lease has nothing to do with that bound since
 * migration 031 (SMD-1023): while a worker holds rows it renews every lease it
 * holds on a heartbeat — `renew_claims`, every --heartbeat seconds; db/lease.ts
 * is the one implementation the four claim passes share — so the lease has to
 * outlast a missed beat, not the batch, and --ttl means one thing: how long a
 * dead worker's rows stay out of the pool. A --ttl under two heartbeats is
 * refused (a run or --dry-run; --status never claims and answers regardless)
 * with the arithmetic shown; --heartbeat not given is a third of the lease, at
 * most 60 s. Until 031 the lease was stamped per batch and could not be moved,
 * and this file grew its default to --batch × the timeout to keep a batch
 * inside it — a batch that outlived its lease was reaped mid-way and repeated
 * by another worker, and three such expiries marked a row failed although
 * every write succeeded. A row a beat finds no longer this worker's — the
 * beats stopped reaching the database for a whole lease — is skipped rather
 * than repeated, and the summary counts it.
 *
 * ── Saying "I know" ─────────────────────────────────────────────────────────
 * Preflight reports a pass unfinished while any row under its key is failed,
 * and the container runs preflight on every start. Right for a row a retry can
 * fix; endless for one the provider refuses permanently — a content filter
 * that rejects one thought on every attempt — where --retry-failed re-fails it
 * every time and the row keeps the vector it had. The over-length refusal has
 * its partial result (the head window, above); a content refusal has none, and
 * until SMD-1067 the only silencers were deleting the thought or clearing its
 * claim row by hand. --accept-failed <thought-id…> is the operator's way to
 * say "I know": the row becomes succeeded with the caveat
 * `kept the vector it had; accepted by the operator: <the failure>`
 * (ACCEPTED_CAVEAT_PREFIX in pass-keys.mjs, the one spelling both tools read) —
 * SMD-1021's rule unchanged: a succeeded row's last_error is what the worker
 * could not do, here what the operator has accepted it will not do. The row's
 * timestamps are left as the FAILURE's, and the bound below is measured from
 * claimed_at — the moment the attempt READ the content the provider refused
 * (015 stamps it at every claim and keeps it after release) — so a thought
 * edited during the attempt, or between the failure and the acceptance, is not
 * covered: that content was never tried, and the next run tries it (first
 * review pass: stamping the acceptance's time would have spoken for content the
 * caveat never described; second: so would the release's, for an edit that
 * landed while the provider was still refusing). Per row, by id; --all accepts
 * every failed row under the job and says that it hides a provider outage as
 * well as a refusal — and takes no ids beside it, since a list beside --all
 * would be read as one or the other silently. Every argument is accounted for:
 * an id after another flag, a flag this tool does not have, a flag given twice,
 * or a flag that takes a value followed by another flag, is refused rather than
 * dropped or read as the value (second and third review passes: `--job
 * --switch-model` would have backfilled the corpus under the key
 * "--switch-model"). An id that is not a failed row under this job refuses the
 * whole command, and nothing is written. So does a failed row whose thought
 * has NO vector (passed over, and said, under --all): acceptance keeps the
 * vector a row has, and a thought with none is invisible to semantic search
 * with nothing afterwards to say so — delete it, or fix its text and
 * --retry-failed. And so does a failed row whose thought was WRITTEN SINCE the
 * attempt read it and is not at the target: the acceptance would be void the
 * moment it was written — every reader applies the bound below — and the row
 * would return to the pool on the next run with the acceptance gone; the
 * content the provider refused is not the content the row has, so
 * --retry-failed tries that first (third review pass). A row whose thought IS
 * at the target — the worker wrote a head window or bare windows before the
 * row failed — is accepted whatever its timestamps: no reader needs the
 * acceptance to leave it, and the counts list it as a caveat. It needs 021's column and 032's
 * nine-argument update_thought, the same refusal a run makes: acceptance is
 * read against the label, and 021's evidence backfill trusts every succeeded
 * row under a key naming a model — it predates acceptance and, applied, is
 * never edited — so a brain that accepted rows before 021 would have them
 * labelled at a model whose pass never wrote their vector. A re-run of 021's
 * body — the remedy for a brain whose schema is older than its ledger, below —
 * does the same to an accepted row whose thought is unlabelled, and a paste of
 * the file alone did, for anyone who followed the remedy this tool printed
 * until SMD-1193. So the re-run is the migrator's — `migrate.ts --reapply`
 * re-runs every recorded migration in one transaction, and runs 021's block
 * with the acceptances out of its sight: a view of the claim table without
 * them shadows the real one for that file, so the block labels from the
 * latest row that is not an acceptance, or not at all (SMD-1421) — and
 * migration 030 carries the corrected rule, applied once to every brain at
 * upgrade: a label whose only evidence is an acceptance
 * under the model's own key goes back to unknown, and the evidence rule labels
 * with accepted rows excluded, so the latest succeeded row BEFORE an
 * acceptance decides. Any successor that labels from claim rows carries the
 * same exclusion; 030 is its spelling.
 *
 * What acceptance means to the two readers of the row, and its bound. The
 * data rule above returns a succeeded row whose thought is not at the target —
 * which an accepted row's thought is, by decision. So the data rule leaves an
 * accepted row, and preflight's `vector models` counts its vector as detail
 * ("accepted by the operator") rather than as a warning — each ONLY WHILE
 * NOTHING HAS WRITTEN THE THOUGHT SINCE THE ATTEMPT READ IT: `updated_at <=
 * claimed_at` (finished_at where a row was never claimed), the shape of the
 * bound 021 gave its backfill and the fifth review pass of SMD-1068 gave the
 * data rule under a backfill key. An edit, or a re-capture, is a new question, and
 * the row returns to the pool as any moved row does (a metadata-only edit
 * reopens it too: one evidence rule, not two). Preflight counts an acceptance
 * only under the OWN key of the model it judges against, the recorded one
 * (pass-keys.mjs's ACCEPTED_BY_MODEL_SQL says why not a backfill key of that
 * model): an acceptance under B's key says "stays where it is while the
 * corpus moves to B", and after a move to C it says nothing — C's own pass has
 * no row for the thought, pools it, and it is accepted under C's key or not.
 * The claim table may lower that warning because the acceptance IS the
 * operator's word about exactly those vectors; clear the table and the warning
 * returns, which is right — the acknowledgement was deleted. Everything else
 * sees an accepted row as the succeeded row it is: enqueue_thoughts skips it
 * by primary key, --retry-failed does not see it, a model change under the
 * model's own key restarts failed rows and expired leases and leaves it (under
 * a backfill key every terminal row restarts, accepted included, as before),
 * and --retry-fallbacks returns it like any caveat — which spends the
 * acceptance: requeue clears last_error, a second refusal fails the row again,
 * and the operator accepts again or not. A caveat describes the pass's write;
 * a later capture by the server does not clear it, and --status lists it until
 * --retry-fallbacks costs one call to find out (true of the head window's
 * caveat since SMD-1021).
 *
 * --retire <key> removes the rows of a SUPERSEDED pass — a key whose
 * `reembed:<model>@<dim>` is not the recorded model (a switch abandoned or
 * reverted), the recorded model at another width (which nothing can complete),
 * or a `reembed:` key naming no model (an abandoned backfill) — as the remedy
 * preflight prints in place of the hand DELETE it printed before. Refused, with
 * nothing written: a key without the reembed: prefix (another tool's pass), a
 * key naming the recorded model — or this shell's, when nothing is recorded —
 * at the recorded width (the column's, when no width is recorded), suffix or
 * not, whose pass can be finished or its failed rows accepted, a key with a
 * live lease (a pass under it is running), and a key with no rows (a typo is
 * the likelier cause). The width judged by is the COLUMN's, before any record: a pass runs
 * at the column's width and no other, so a record that disagrees with the
 * column (a hand edit, a restore from another brain) must not make the one
 * finishable key superseded (third review pass). The lease check and the
 * DELETE are one transaction with the key's rows locked, the DELETE takes
 * exactly the rows the check locked, and the record's row is read FOR UPDATE
 * inside it — so a claim taken meanwhile is not lost under it, and a
 * --switch-model back to that model either commits first and is seen, or
 * waits (first to third review passes). The corpus line printed after, judged
 * against the current model, says what the rows still are: the record of the
 * pass is gone, the vectors it wrote are not, and `vector models` reports them
 * until they are re-embedded.
 *
 * Both are maintenance modes like --status: they need the claim table and
 * nothing else — no provider, no model recorded — and refuse to be combined
 * with each other or with --status, --switch-model, --retry-failed or
 * --retry-fallbacks (one thing at a time); --dry-run says what either would
 * do. --accept-failed is refused from a shell whose model is not the recorded
 * one: the failed rows under this shell's key are a pass that has not recorded
 * itself — run it with --switch-model, and accept what it leaves.
 *
 * ── Where the code is (SMD-4313) ────────────────────────────────────────────
 * db/reembed-status.ts holds the pool's rules, the counts and lists the run
 * shares with --status, and the operator's verbs (--retire, --accept-failed,
 * --status and --dry-run). They are top-level functions. Each one that reads
 * the run takes its StatusContext, which reembedWith builds once the key's
 * target and the record are read; the pool's rules take only a connection, a
 * target and whether the key is a backfill. This file keeps the options, the
 * backlog the sleep scheduler reads, the start, the run and the CLI.
 */

import type { SQL } from "bun";
import { embeddingConfigWarnings, embeddingContract, validateEmbeddingConfig } from "./config.mjs";
import {
  REAPPLY_COMMAND,
  UPDATE_THOUGHT_SIGNATURE,
  UPDATE_THOUGHT_SIGNATURE_9,
  UPDATE_THOUGHT_SIGNATURE_10,
} from "./plan-config.mjs";
import {
  parseReembedKey,
  poolModelFor,
  REEMBED_KEY_PREFIX,
  reembedKey,
} from "./pass-keys.mjs";
import { createEmbedder, isRedirect, PROVIDER_ERROR_CHARS, ProviderError, providerDown, resolveEmbedConfig, shownBase, type EmbedEnv } from "../server-portable/embed.ts";
import { installBackgroundSlots } from "../server-portable/slots.ts";
import { localKnob, mayLeaveBox, ROW_UNITS, type EgressSubject } from "../server-portable/egress.ts";
import { ALONE_OUTAGES, blanketGate, databaseUnavailable, egressDescription, egressRefusal, fault, followClassify, isOut, modelMissing, probedFault, ProviderOutage, throughOutage, Unreturned, waitAtStart, waitForDatabase, waitOutProvider, type Probe, type StartRefusal, type StartResult } from "./worker-bootstrap.ts";
import { passStamper, stampKey, type PassStamper } from "./pass-stamp.ts";
import { heartbeatKeyCarried, shellWord } from "../server-portable/brain-info.ts";
import { actorPayload } from "../server-portable/store.ts";
import { chunkRecipe } from "../server-portable/lineage.ts";
import { asPass, withCallWaits } from "../server-portable/model-call.ts";
import { DEFAULT_TTL_S, heartbeatFor, leaseRefusal, leaseRelease, MAX_BATCH, MAX_WORKERS, sleepUnless, stopOnSignals, STOPPED_EARLY, admitted, inHandCalls, callWaitsFor, type Admit, type InHandAbort, type PassStop } from "./lease.ts";
import { commandLine, numberIn, optionReader, type Writer } from "./cli.ts";
import { claimWorker, passRun, setBackAborted, type ReleaseHost } from "./claim-loop.ts";
import { closeThenExit, databaseUrl, openSql, type SessionSettings } from "./connect.ts";
import {
  acceptFailed,
  counts,
  failuresAndHint,
  judgedAsPreflight,
  poolRules,
  printCorpusByModel,
  printCounts,
  printDuplicateGroups,
  printFallbacks,
  printPreflightNote,
  printStatus,
  requeue,
  retire,
  staleUnderThisJob,
  stoppedBefore,
  unlabelledPooled,
  withCaveat,
  type StatusContext,
} from "./reembed-status.ts";

/**
 * Every argument accounted for (db/cli.ts): an id after another flag, a flag
 * this tool does not have, a flag given twice or one that takes a value
 * followed by another flag is refused rather than dropped — `--accept-failed a
 * --dry-run b` would accept one row and exit 0 (second review pass), and `--job
 * --switch-model` read "--switch-model" as the key and backfilled the corpus
 * under it (third). Ids go right after --accept-failed. run()'s refusals of a
 * number end with the same flag list the CLI's do.
 */
const FLAGS = {
  url: "one", workers: "one", batch: "one", ttl: "one", heartbeat: "one", job: "one", retire: "one",
  follow: "optional",
  "accept-failed": "many",
  status: "none", "dry-run": "none", "switch-model": "none", "retry-failed": "none", "retry-fallbacks": "none", all: "none",
} as const;
const HINTS = { url: "<postgres://…>", follow: "[SECONDS]", job: "<reembed:model@dim[:suffix]>", retire: "<reembed:model@dim[:suffix] — preflight prints it>", "accept-failed": "<thought-id …> (right after it, before any other flag)", all: "(with --accept-failed)" };

/**
 * What one re-embed run is asked to do — the CLI's flags, typed (SMD-2304).
 * A number left out takes the CLI's default, and one given is held to its
 * flag's rule and refused in the CLI's words, where the CLI refuses it:
 * --workers and --batch first, --ttl and --heartbeat after the embedding
 * configuration is judged. `acceptFailed` is --accept-failed's ids, [] for
 * the flag alone (beside `all`, or to be shown the failed rows); `retire` is
 * --retire's key. An absent option may also be null.
 *
 * `sql`, when given, is the caller's client — used in place of `url`, and
 * never closed here. It needs a connection per worker and a spare the
 * heartbeat beats through (db/lease.ts), so at least workers + 1 (the `max`
 * option), free for the run: a pool another run or caller is using at the
 * same time takes the spare. A reserved connection or a transaction's handle
 * is refused. `env` is what the run reads for the embedding model and width
 * (config.mjs's rules, embeddingContract), the provider, the chunking and the
 * egress policy: process.env when absent.
 *
 * `signal` stops the pass as the CLI's first signal does: every worker after
 * the thought in hand, its unfinished claims back to the pool. Aborted before
 * the pass begins, it stops the run before its next write — the record and
 * the pool's one transaction — and run() returns 130 (a statement already
 * committed stays so); --retire and --accept-failed stop the same way before
 * their write, saying so. --status and --dry-run only read, and do not read
 * it. `onPass` is called once, as a run's workers start — where the CLI
 * installs its signal handlers (stopOnSignals) — with the pass's stop
 * (db/lease.ts's PassStop); --status, --dry-run, the maintenance modes and a
 * run with nothing to do have no pass — a follower's has, even idle, as its
 * start goes through (`onStart`). Its hard stop returns the leases at
 * once and aborts the embedding call in hand (SMD-2679), and run() returns
 * 130 once that call has ended — at once — or the statement in hand has, a
 * database statement having no bound (a row lock it waits on) — writing and
 * releasing nothing more for the thought in hand: a
 * vector already sent to update_thought lands, the claim back in the pool
 * unmarked, and the next run re-embeds it. A call after run() has returned
 * does nothing.
 */
export interface ReembedOptions {
  url?: string;
  sql?: SQL;
  env?: Record<string, string | undefined>;
  workers?: number;
  batch?: number;
  ttl?: number;
  heartbeat?: number;
  job?: string;
  retire?: string;
  acceptFailed?: readonly string[];
  all?: boolean;
  status?: boolean;
  dryRun?: boolean;
  switchModel?: boolean;
  retryFailed?: boolean;
  retryFallbacks?: boolean;
  writer?: Writer;
  signal?: AbortSignal;
  onPass?: (stop: PassStop, abortInHand: InHandAbort) => void;
  /**
   * --follow SECONDS (SMD-2679): after the pass, poll every SECONDS — each
   * poll pools again (the data rule and the rows not at the target, or every
   * thought under a backfill key; no trigger feeds this pool) and drains what
   * it finds — until a signal, exiting 0 then; the hard stop exits 130.
   * Refused beside --switch-model (a follower never switches the model),
   * --retire and --accept-failed. A configured model other than the one
   * ob1_config records is the start's refusal of kind `model-switch`, and the
   * record moving under a running follower ends it so at its next poll, after
   * the pass in hand drains; no record at all is recorded, as a run records it.
   * The database and the provider not answering are waited out (SMD-2679 PR
   * 4a-2b); the provider refusing the request itself ends it with 2.
   */
  follow?: number;
  /**
   * A follower's heartbeat in place of its own `heartbeat:reembed:<job>` row
   * (db/pass-stamp.ts): the sleep scheduler's (SMD-2679 PR 4b). Null stamps
   * nothing. Unused by a one-shot run, which stamps nothing.
   */
  stamper?: PassStamper | null;
  /**
   * The sleep scheduler's alone (SMD-4254): a follower's wait on an outage that made a thought a suspect
   * (ProviderOutage's byThought) probes the provider every this many ms from the wait's start, no doubling and nothing
   * carried from the last wait (waitOutProvider's fixedProbeMs) — the scheduler leaves such a wait running within a
   * bound a wait and a cap a period, which the doubling schedule carried across an isolation's waits passed. A positive
   * number of ms, which db/sleep.ts checks; left out — a follower run by hand — every outage keeps its schedule.
   */
  thoughtProbeMs?: number;
  /**
   * A follower's start alone, as extract-entities.ts's (SMD-2752): the
   * banner, the egress gate, the tables, the recorded model and the
   * provider's probe — then 0, before the pass's first write (the record, a
   * --retry-*, the pool); or the start's refusal (2). Needs `follow`, and no
   * `status` or `dryRun`.
   */
  check?: boolean;
  /** False leaves out the start's banner — the job, embedding, egress and chunks lines, the recorded model's line, the unlabelled rows' warning — and the workers line, for a pass the sleep scheduler drives (extract-entities.ts's). A refusal still says what it refuses. */
  banner?: boolean;
  /** False leaves out the end-of-run summary — the counts, the duplicate groups, the fallbacks, the failures, the corpus by model — for a pass the sleep scheduler drives. */
  summary?: boolean;
  /** How the start went (worker-bootstrap.ts's StartResult): through, or refused and why — called once, as the pass begins or as the start refuses. */
  onStart?: (r: StartResult) => void;
  /** Postgres settings the run's own client opens every connection with (connect.ts's `session`): the sleep scheduler's budget. Refused beside `sql`. */
  session?: SessionSettings;
  /**
   * The admit gate (db/lease.ts's Admit, SMD-3379 PR 1b): awaited before each
   * claim, before the start's drain and before each follower poll's pool. A
   * worker waits holding no claim, and a stop while it waits ends it there, as
   * does the drain ending for a reason of its own (the provider's outage or
   * refusal, a halt on its first answer, the record moving, a worker's throw).
   * A claim takes one thought under it unless `batch` says otherwise, so a
   * closed gate holds a worker after the thought in hand, not after eight.
   * The start's own pool is made before the pass's stop exists, and is not
   * gated. Unused by --status and --dry-run.
   */
  admit?: Admit;
}

/**
 * Re-embed's backlog under a model's own key, read only: the rows pending or
 * in flight, those a follower's first pool would add — the thoughts not at the
 * key's model with no row under it, and the data rule's succeeded rows whose
 * thought has moved — and the failed ones. The sleep scheduler reads it as its
 * re-embed pool (SMD-2679 PR 4b): an empty backlog starts no pass, so no probe
 * loads the embedding model for nothing. Writes nothing; reaches no provider.
 * `mine`: count only the leases that process can work — expired, or its own
 * since it began — so another process's live lease, which its follower would
 * not claim, does not hold its sleep (review pass 1: extraction waited out a
 * crashed run's 900 s lease). `unlabelled`: of the unpooled, the vectors that
 * carry no model — a brain from before migration 021, which nothing vouches for.
 */
export async function reembedBacklog(sql: SQL, job: string, mine?: { prefix: string; since: Date }): Promise<{ pending: number; claimed: number; unpooled: number; failed: number; unlabelled: number }> {
  const model = parseReembedKey(job)?.model;
  if (model === undefined) throw new Error(`reembedBacklog: ${job} names no model`);
  const { poolable, doneButNotAtTarget } = poolRules(sql, model, false);
  // One statement, so one snapshot: a claim made between two reads would count as neither (sleep.ts's poolOf).
  const [counts] = await sql`
    SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
           count(*) FILTER (WHERE status = 'claimed' AND ${mine === undefined ? sql`true` : sql`(ttl_expires_at < now() OR (starts_with(worker_id, ${mine.prefix}) AND claimed_at >= ${mine.since}::timestamptz))`})::int AS claimed,
           count(*) FILTER (WHERE status = 'failed')::int AS failed,
           -- In a WHERE of its own, not a FILTER: a sublink in a FILTER runs once per succeeded row (a SubPlan, 4 µs a
           -- row, 7–9 s at 2.5M rows), where here it is pulled up into a semi-join over the thoughts not at the model,
           -- as the follower's own requeue plans it (review pass 3: 340 ms at 2.5M).
           (SELECT count(*)::int FROM thought_work_claims WHERE work_type = ${job} AND ${doneButNotAtTarget()}) AS moved,
           (SELECT count(*)::int FROM thoughts t
             WHERE ${poolable()} AND NOT EXISTS (SELECT 1 FROM thought_work_claims c WHERE c.thought_id = t.id AND c.work_type = ${job})) AS unpooled,
           (SELECT count(*)::int FROM thoughts t
             WHERE t.embedding IS NOT NULL AND t.embedding_model IS NULL AND NOT EXISTS (SELECT 1 FROM thought_work_claims c WHERE c.thought_id = t.id AND c.work_type = ${job})) AS unlabelled
      FROM thought_work_claims WHERE work_type = ${job}`;
  return { pending: Number(counts.pending), claimed: Number(counts.claimed), unpooled: Number(counts.unpooled) + Number(counts.moved), failed: Number(counts.failed), unlabelled: Number(counts.unlabelled) };
}

/** The run's numbers read first, or the refusal of the first that breaks its flag's rule, in the CLI's order. */
function numbers(opts: ReembedOptions): { workers: number; batch: number; follow: number } | string {
  const readOption = optionReader(FLAGS, HINTS);
  const workers = readOption("--workers", opts.workers, 2, { min: 1, max: MAX_WORKERS });
  if (typeof workers === "string") return workers;
  // One thought a claim under the admit gate (SMD-3379 PR 1b), else the CLI's eight.
  const batch = readOption("--batch", opts.batch, opts.admit ? 1 : 8, { min: 1, max: MAX_BATCH });
  if (typeof batch === "string") return batch;
  // 0 when absent: no following (extract-entities.ts's rule).
  const follow = readOption("--follow", opts.follow, 0);
  if (typeof follow === "string") return follow;
  return { workers, batch, follow };
}

/**
 * The lease's numbers, read after the embedding configuration as the CLI
 * reads them (the lease pair itself is a run's refusal, below, which --status
 * answers regardless). Whole seconds: claim_thoughts and renew_claims take
 * ints.
 */
function leaseNumbers(opts: ReembedOptions): { ttl: number; heartbeat: number } | string {
  const readOption = optionReader(FLAGS, HINTS);
  const ttl = readOption("--ttl", opts.ttl, DEFAULT_TTL_S);
  if (typeof ttl === "string") return ttl;
  const heartbeat = readOption("--heartbeat", opts.heartbeat, heartbeatFor(ttl));
  if (typeof heartbeat === "string") return heartbeat;
  return { ttl, heartbeat };
}


/**
 * The modes' own rule — one thing at a time (see "Saying I know": the two
 * maintenance modes write claim rows, not vectors, and combine with nothing
 * but --dry-run), and --all only with --accept-failed — as the refusal, in the
 * CLI's order and words, or null. Pure; the CLI and run() both refuse through
 * it (SMD-2304).
 */
export function modeProblem(opts: Pick<ReembedOptions, "status" | "acceptFailed" | "retire" | "switchModel" | "retryFailed" | "retryFallbacks" | "all" | "follow">): string | null {
  const accepting = opts.acceptFailed != null;
  const retiring = opts.retire != null;
  const modes = [opts.status === true && "--status", accepting && "--accept-failed", retiring && "--retire"].filter(Boolean) as string[];
  const runFlags = [opts.switchModel === true && "--switch-model", opts.retryFailed === true && "--retry-failed", opts.retryFallbacks === true && "--retry-fallbacks"].filter(Boolean) as string[];
  if (modes.length > 1 || ((accepting || retiring) && runFlags.length > 0)) {
    return `  ${[...modes, ...runFlags].join(" and ")} do not combine — one thing at a time (--dry-run combines with any one of them).`;
  }
  if (opts.all === true && !accepting) return "  --all belongs to --accept-failed.";
  // A follower re-embeds to the model ob1_config records, and polls; the
  // maintenance modes write once (SMD-2679).
  const unfollowed = [opts.switchModel === true && "--switch-model", accepting && "--accept-failed", retiring && "--retire"].filter(Boolean) as string[];
  if (opts.follow != null && opts.follow !== 0 && unfollowed.length > 0) {
    return `  --follow and ${unfollowed.join(" and ")} do not combine — a follower never switches the model (run --switch-model by hand), and --retire and --accept-failed write once.`;
  }
  return null;
}

/**
 * A --job key without the reembed: prefix, refused in every mode — a run,
 * --retry-failed, --retry-fallbacks, --accept-failed, --retire, --status and
 * --dry-run alike — before the client opens, so nothing is written (SMD-1311):
 * every reader and writer here is scoped to the key alone, and another tool's
 * key would put this tool's requeues and pool over that tool's rows. In the
 * shape --retire's refusal of the same key takes. See "What preflight sees".
 */
function jobKeyProblem(job: string | null | undefined): string | null {
  if (job == null || job.startsWith(REEMBED_KEY_PREFIX)) return null;
  return `\n  Refusing --job ${job}: its key does not start with ${REEMBED_KEY_PREFIX}, so it is another tool's pass, not this one's. Nothing was written.`;
}

/**
 * The re-embed pass and its maintenance modes, callable: the CLI's run,
 * returning the code the CLI exits with — 0 done or nothing to do, 1 rows
 * failed, leased or pending, 2 usage, configuration, the schema or the
 * provider, 130 a signal. Nothing happens at import. A database error outside
 * a thought's own handling — the claim table's check refused, say — rejects,
 * as the CLI's stack dump always showed; run()'s own client is closed first.
 */
export async function run(opts: ReembedOptions): Promise<number> {
  // Its model calls labelled with the pass, for the model-call seam's hook (SMD-3379 PR 2a).
  return asPass("reembed", () => runPass(opts));
}

/** run's body, inside its pass's label: the start every claim pass makes (claim-loop.ts's passRun), then the pass. */
async function runPass(opts: ReembedOptions): Promise<number> {
  return passRun(opts, {
    script: "reembed.ts",
    worker: "reembed",
    flags: FLAGS,
    hints: HINTS,
    // A blank --job, --retire or --accept-failed is refused (review pass 1: run() pooled under the key '').
    blank: { job: opts.job, retire: opts.retire, "accept-failed": opts.acceptFailed },
    numbers: () => numbers(opts),
    // The modes' rule, then the key's (SMD-1311), then check's: a follower's
    // start, its probe included; beside --status or --dry-run the probe is
    // skipped, and a start reported through would be none.
    refusal: (settled) => modeProblem(opts) ?? jobKeyProblem(opts.job) ?? (opts.check && (!settled.follow || opts.status === true || opts.dryRun === true) ? "reembed.ts: check is a follower's start — pass follow beside it, and no --status or --dry-run." : null),
    // --status and --dry-run only read, and read on; --retire and
    // --accept-failed write, and stop as a run does.
    writes: () => opts.status !== true && opts.dryRun !== true,
    // Re-embed resolves no worker key: a client alone is enough.
    workerKey: false,
    stopped: () => (opts.retire != null ? stoppedBefore("--retire") : opts.acceptFailed != null ? stoppedBefore("--accept-failed") : STOPPED_EARLY),
    // null where no reader takes the job's key, as after the refusal of a model
    // name outside the alphabet, or of a --job outside it, or the embedding
    // configuration's refusal before it under such a key: a row ended under
    // that key would be one nothing reads (SMD-4626, as retag.ts's).
    refusedJob: () => {
      const { model, dim } = embeddingContract(opts.env ?? process.env);
      const job = opts.job ?? reembedKey(model, dim);
      return heartbeatKeyCarried(stampKey("reembed", job)) ? job : null;
    },
    body: (sql, heard, settled, out, err, signal) => reembedWith(sql, heard, settled, out, err, signal),
  });
}

/** The run once its options are settled: the script's body as it was, printing through the Writer and returning where it exited. */
async function reembedWith(sql: SQL, opts: ReembedOptions, settled: { workers: number; batch: number; follow: number }, out: Writer["out"], err: Writer["err"], detach: AbortSignal): Promise<number> {
  const { workers: WORKERS, batch: BATCH, follow: FOLLOW } = settled;
  const ADMIT = opts.admit;
  /** The start alone, for the sleep scheduler's check: run() refused it without follow. */
  const CHECK = opts.check === true;
  /** The start's banner, which a pass the scheduler drives leaves to its check. */
  const say: Writer["out"] = opts.banner === false ? () => {} : out;
  /** The end-of-run summary's queries, which a pass the scheduler drives leaves out. */
  const SUMMARY = opts.summary !== false;
  /** A start refusal: said, reported to `onStart` as which it is, 2 (extract-entities.ts's). */
  const refused = (kind: StartRefusal, line: string): number => {
    err(line);
    opts.onStart?.({ ok: false, refused: kind });
    return 2;
  };
  const env = opts.env ?? process.env;
  const STATUS_ONLY = opts.status === true;
  const DRY_RUN = opts.dryRun === true;
  const SWITCH_MODEL = opts.switchModel === true;
  const RETRY_FAILED = opts.retryFailed === true;
  const RETRY_FALLBACKS = opts.retryFallbacks === true;
  const ACCEPT_FAILED = opts.acceptFailed != null;
  const ACCEPT_IDS: readonly string[] = opts.acceptFailed ?? [];
  const ACCEPT_ALL = opts.all === true;
  const RETIRE = opts.retire != null;
  const RETIRE_KEY = opts.retire ?? undefined;
  /** config.mjs's EMBEDDING_MODEL, EMBEDDING_DIM and EMBEDDING_DIMENSIONS over the environment this run reads — the CLI's are those constants. */
  const { model: EMBEDDING_MODEL, dim: EMBEDDING_DIM, truncate: EMBEDDING_DIMENSIONS } = embeddingContract(env);
  /**
   * A caller's signal aborted before the pass began stops the run before its
   * next write, returning 130, as a signal before the CLI's handlers ends the
   * process where it stands. Aborted during the record and the pool's
   * transaction, a run that then finds nothing to do returns that run's own
   * 0 or 1: no write is left to stop before.
   */
  const stoppedEarly = (line: string = STOPPED_EARLY): boolean => {
    if (opts.signal?.aborted !== true) return false;
    err(line);
    return true;
  };
  /**
   * A statement of a follower's start, before its first claim, outlasting the
   * database going away (worker-bootstrap.ts's throughOutage, SMD-2679 PR
   * 4a-2b, as extract-entities.ts's): the sleep scheduler starts a pass at every
   * sleep and meets a restarting database there. Null when the caller's
   * signal ends the wait. A one-shot run, and --status or --dry-run beside
   * --follow, reject on the error as before.
   */
  const startSaid = { down: false };
  const atStart = <T>(read: () => Promise<T>): Promise<T | null> =>
    FOLLOW && !STATUS_ONLY && !DRY_RUN ? throughOutage(read, { wake: opts.signal ?? new AbortController().signal, said: startSaid, out, err }) : read();
  /** An atStart wait the caller's signal ended (its null): a stop before the pass began. */
  const stoppedWaiting = (): number => {
    err(STOPPED_EARLY);
    return 130;
  };
  /**
   * The pass and its target. See migration 015's header on why the target is
   * in the key. It starts with the reembed: prefix — run() refused any other
   * (jobKeyProblem) — so preflight attributes it to this tool.
   */
  const JOB = opts.job ?? reembedKey(EMBEDDING_MODEL, EMBEDDING_DIM);
  // A key that names a model must name this one — see "Changing model" in the
  // header. Judged from the same variables the embedder resolves; refused where
  // the other refusals are, so --status still answers and --dry-run reports it.
  const refusalJob: string | null = (() => {
    const named = parseReembedKey(JOB);
    if (!named || (named.model === EMBEDDING_MODEL && named.dim === EMBEDDING_DIM)) return null;
    return (
      ` --job ${JOB} names a pass to ${named.model} @ ${named.dim}, but this shell is configured for ${EMBEDDING_MODEL} @ ${EMBEDDING_DIM}:\n` +
      `  the run would write ${EMBEDDING_MODEL}'s vectors and record them as ${named.model}'s. Set OB1_EMBEDDING_MODEL and\n` +
      `  OB1_EMBEDDING_DIM to what the key names, or drop --job.`
    );
  })();

  // ── Configuration ───────────────────────────────────────────────────────────

  const problems = validateEmbeddingConfig(EMBEDDING_DIM, EMBEDDING_MODEL, EMBEDDING_DIMENSIONS);
  if (problems.length > 0) {
    err("Embedding configuration is not usable:\n");
    for (const p of problems.slice(0, -1)) err(`  ✗ ${p}`);
    return refused("usage", `  ✗ ${problems[problems.length - 1]}`);
  }
  for (const w of embeddingConfigWarnings(EMBEDDING_DIM, EMBEDDING_MODEL, EMBEDDING_DIMENSIONS)) err(`  ⚠  ${w}`);
  // A follower of its own whose heartbeat row no reader takes — a model name
  // outside the alphabet, or one too long for the key — is seen by neither the
  // sleep scheduler, which would run beside it, nor preflight: refused, as the
  // scheduler keeps such a name out of sleep. A one-shot run writes no row
  // (SMD-3486 review pass 2). This refusal does not print the key: what makes
  // it unfit may be a character a log should not carry either. Refused as
  // usage, so onStart hears it as every start refusal; run() ends no row
  // under that key, which no reader takes either (SMD-4626, as retag.ts's).
  if (FOLLOW && opts.stamper === undefined && !STATUS_ONLY && !DRY_RUN && !heartbeatKeyCarried(stampKey("reembed", JOB))) {
    return refused("usage",
      `\n  Refusing to follow: this follower's heartbeat row would be one the sleep scheduler and preflight do not read — the model name or --job holds a character outside ASCII letters, digits and . _ : @ / + -, or is too long for the key (at most 120 characters after heartbeat:reembed:).\n` +
        `  Neither would see it, and the scheduler would run beside it. Run it without --follow: a one-shot run writes no row, and re-embeds what there is.`);
  }

  /**
   * A Writer's throw from inside processRow, the embedder's own lines
   * included, marked so the worker's catch rethrows it — the Writer's error
   * rejects run() — rather than recording it as the thought's failure on a
   * claim whose write may have gone through.
   */
  class WriterThrow {
    constructor(readonly error: unknown) {}
  }
  const errInRow = (line: string): void => {
    // A row's sibling calls still in flight when run() returned — a blurb
    // answering after a Writer's throw rejected it — say nothing more
    // (review pass 2).
    if (detach.aborted) return;
    try {
      err(line);
    } catch (e) {
      throw new WriterThrow(e);
    }
  };

  const embedConfig = resolveEmbedConfig(env as EmbedEnv);
  // Not remembering a refusal: see "The head window, recorded" in the header.
  // Its own lines (a fallback to the head window, a blurb refused) through
  // the Writer, as a row's: a throw there is the Writer's (review pass 1).
  const embedder = createEmbedder(() => embedConfig, { rememberRefusal: false, log: errInRow });

  // The lease is renewed on a heartbeat while the worker holds rows — see the
  // header — so it has to outlast a missed beat, not the batch; db/lease.ts
  // holds the rule the four claim passes share (leaseNumbers, above).
  const lease = leaseNumbers(opts);
  if (typeof lease === "string") return refused("usage", lease);
  const { ttl: TTL, heartbeat: HEARTBEAT } = lease;
  // Read-only modes never claim, so they answer whatever the lease; --dry-run
  // reports the refusal a run would make, alongside the 018 check below.
  const refusalTtl: string | null = (() => {
    const r = leaseRefusal(TTL, HEARTBEAT, opts.heartbeat == null);
    return r === null ? null : ` ${r}`;
  })();

  say(`  job:       ${JOB}`);
  say(`  embedding: ${embedConfig.embeddingModel} @ ${embedConfig.embeddingDim} dimensions, via ${shownBase(embedConfig.embeddings)}, ${embedConfig.timeoutMs / 1000} s per call`);
  // What may leave the box (SMD-1903): a row the gate refuses is a failed claim
  // naming the rule, retried by --retry-failed once the policy or the endpoint
  // changes; the text never went anywhere.
  say(`  egress:    ${egressDescription(embedConfig.embeddings, embedConfig.egress, localKnob(embedConfig, "embeddings"))}${embedConfig.chunkContext ? `; blurbs: ${egressDescription(embedConfig.chat, embedConfig.egress, localKnob(embedConfig, "chat"))}` : ""}`);
  {
    // A policy that refuses whatever the row (SMD-1903): stop before claiming,
    // rather than fail every row in the pool one at a time. A dry run and
    // --status still report — the banner's egress line says why a run would not.
    // Units a re-embed carries: the row's own metadata and text, never an
    // actor — this pass has no worker key (second review pass).
    const blanket = blanketGate({ endpoint: embedConfig.embeddings, policy: embedConfig.egress, units: ROW_UNITS, verb: "re-embedded", localKnobKey: localKnob(embedConfig, "embeddings") });
    // --retire and --accept-failed write claim rows, not vectors, and dial
    // nothing: bookkeeping the gate has no say over (second review pass).
    if (blanket && !STATUS_ONLY && !DRY_RUN && !RETIRE && !ACCEPT_FAILED) return refused("egress", `\n  ${blanket}`);
    // The blurbs are chat calls: refused, every long row's claim fails on them
    // (a bare window is a failure here, since no caller is told) and
    // --retry-failed would revisit each uselessly. Said before the pass.
    const blurbs = embedConfig.chunkContext ? egressRefusal(embedConfig.chat, embedConfig.egress, ROW_UNITS) : null;
    if (blurbs) err(`  ⚠  OB1_CHUNK_CONTEXT is on and every blurb call would be refused (${blurbs}) — every long row's claim will fail on its blurbs; turn the context off for this pass, or declare the chat endpoint local (${localKnob(embedConfig, "chat")}=1)`);
  }
  say(`  chunks:    ${embedConfig.chunkTokens}-token windows above ${embedConfig.chunkThreshold} (${embedConfig.chunkTokensFrom === "window" ? `from ${embedConfig.embeddingModel}'s ${embedConfig.modelWindow}-token window` : embedConfig.chunkTokensFrom === "OB1_CHUNK_TOKENS" ? "OB1_CHUNK_TOKENS" : "the default, window unknown"}), overlap ${embedConfig.chunkOverlap}, context ${embedConfig.chunkContext ? `on (blurbs via ${shownBase(embedConfig.chat)})` : "off"}`);

  // ── The database's side of the contract ─────────────────────────────────────

  const claimsRead = await atStart(() => sql`SELECT to_regclass('thought_work_claims') IS NOT NULL AS present`);
  if (claimsRead === null) return stoppedWaiting();
  const [claims] = claimsRead;
  if (!claims.present) return refused("tables", "\n  thought_work_claims does not exist. Apply migration 015 first:\n    cd db && bun migrate.ts --url …");

  const colRead = await atStart(() => sql`
    SELECT atttypmod AS width FROM pg_attribute
    WHERE attrelid = 'thoughts'::regclass AND attname = 'embedding'`);
  if (colRead === null) return stoppedWaiting();
  const [col] = colRead;
  if (Number(col?.width) !== embedConfig.embeddingDim) {
    return refused("usage",
      `\n  thoughts.embedding is vector(${col?.width}) but OB1_EMBEDDING_DIM=${embedConfig.embeddingDim}.\n` +
        `  This tool re-embeds at the column's width. A width change is a schema migration —\n` +
        `  the column, thought_chunks.embedding, both HNSW indexes and every function that\n` +
        `  names vector(${col?.width}) — and no migration for it exists yet. Set OB1_EMBEDDING_DIM=${col?.width}\n` +
        `  (with OB1_EMBEDDING_DIMENSIONS=on for a model that is wider natively) or stop here.`
    );
  }

  const recordedRead = await atStart(() => sql`SELECT key, value FROM ob1_config WHERE key IN ('embedding_model', 'embedding_dim')`);
  if (recordedRead === null) return stoppedWaiting();
  const recorded = Object.fromEntries((recordedRead as { key: string; value: string }[]).map((r) => [r.key, r.value]));
  const modelChange = recorded.embedding_model !== undefined && recorded.embedding_model !== embedConfig.embeddingModel;
  /** The run records the model — a change, or no record to compare with — and starts every pass to it over. */
  const recordModel = modelChange || recorded.embedding_model === undefined;
  // The retry flags select subsets of the rows recording the model returns anyway.
  // --retry-failed selects a subset of the rows the start-over returns on a
  // model change; --retry-fallbacks does not (since 021 the start-over returns
  // failed rows and expired leases, and a caveat row is neither — second review
  // pass), so it is honoured on every run.
  // Settled again by a follower's first pool, which reads the record itself:
  // one written since this read is not recorded over (review pass 2).
  let retryFailed = RETRY_FAILED && !recordModel;
  const retryFallbacks = RETRY_FALLBACKS;
  if (recorded.embedding_model === undefined) {
    say(`  ob1_config records no embedding model (migration 006 not applied?); the pass will record ${embedConfig.embeddingModel}`);
  } else if (modelChange) {
    say(`  model change: ob1_config records ${recorded.embedding_model}; this pass embeds with ${embedConfig.embeddingModel}`);
  } else if (poolModelFor(JOB) === null) {
    say(`  same model as ob1_config records — a backfill under ${JOB}: every thought without a row under it is pooled`);
  } else if (parseReembedKey(JOB) !== null && parseReembedKey(JOB)!.model !== embedConfig.embeddingModel) {
    // --status for a key naming another model (a run is refused below): the
    // counts are the key's, not this shell's, and say so.
    say(`  --job ${JOB} names ${parseReembedKey(JOB)!.model}: the counts below are judged against it, not this shell's ${embedConfig.embeddingModel}`);
  } else {
    say(`  same model as ob1_config records — this run pools the rows not at it; a same-model backfill over every row is --job ${shellWord(`${JOB}:<suffix>`)}`);
  }
  // The --job refusal first: a key naming another model is refused before the
  // model-change refusal below can ask for --switch-model on its behalf.
  if (refusalJob && !STATUS_ONLY && !DRY_RUN && !RETIRE && !ACCEPT_FAILED) return refused("usage", `\n ${refusalJob}`);
  // A follower never switches the model (SMD-2679): its own kind, permanent —
  // a retry reads the same record.
  if (modelChange && FOLLOW && !STATUS_ONLY && !DRY_RUN) {
    return refused("model-switch",
      `\n  Refusing to follow: ob1_config records ${recorded.embedding_model} and this follower is configured for ${embedConfig.embeddingModel}.\n` +
        `  A follower never switches the model. To switch, run by hand: OB1_EMBEDDING_MODEL=${shellWord(embedConfig.embeddingModel)} bun db/reembed.ts --url … --switch-model\n` +
        `  If OB1_EMBEDDING_MODEL is simply set wrong for this follower, fix it instead.`);
  }
  if (modelChange && !SWITCH_MODEL && !STATUS_ONLY && !DRY_RUN && !RETIRE && !ACCEPT_FAILED) {
    return refused("model-switch",
      `\n  Refusing to re-embed with a model other than the one ob1_config records without --switch-model.\n` +
        `  Every vector in the corpus would be replaced by ${embedConfig.embeddingModel}'s, and ob1_config\n` +
        `  would be updated so preflight accepts a server configured for it. If that is the intent:\n` +
        `    OB1_EMBEDDING_MODEL=${shellWord(embedConfig.embeddingModel)} bun db/reembed.ts --url … --switch-model\n` +
        `  If OB1_EMBEDDING_MODEL is simply set wrong in this shell, fix it instead.`
    );
  }

  // The schema the pass writes to. The body the pass will CALL — the exact
  // ten-argument signature (046; this pass's positional eight resolve through
  // its defaults), as preflight resolves match_thoughts, not any function of that
  // name — is asked for 018's contract sentinel: a marker in pg_proc.prosrc,
  // which every CREATE OR REPLACE rewrites, rather than a field name a comment
  // could carry (a pass against 013's update_thought fails every legacy twin for
  // ever — see the header). And the column the pass reads and writes,
  // thoughts.embedding_model (021). The ledger decides the remedy: a brain
  // whose body was removed or replaced from outside the migrations records the
  // migration as applied while the body is older, and "apply it" would be a
  // no-op there. Read here so --dry-run can
  // report the refusal a run would make; --status is answered whatever the
  // schema, since it never calls update_thought.
  const fnRead = await atStart(() => sql`
    SELECT
      EXISTS (SELECT 1 FROM pg_proc
              WHERE oid = to_regprocedure(${"public." + UPDATE_THOUGHT_SIGNATURE})
                AND prosrc LIKE '%ob1:unchanged-edit-not-duplicate%') AS present,
      EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_name = 'thoughts' AND column_name = 'embedding_model') AS labelled,
      -- 032's nine-argument form alone: a brain at 044 under this tree, whose
      -- missing piece is 046, not 032 (SMD-1730, fourth review pass).
      EXISTS (SELECT 1 FROM pg_proc
              WHERE oid = to_regprocedure(${"public." + UPDATE_THOUGHT_SIGNATURE_9})) AS nine,
      -- 046's ten-argument form alone: a brain at 060, whose missing piece is
      -- 061 — the lineage envelope this pass sends (SMD-1731).
      EXISTS (SELECT 1 FROM pg_proc
              WHERE oid = to_regprocedure(${"public." + UPDATE_THOUGHT_SIGNATURE_10})) AS ten,
      to_regclass('schema_migrations') IS NOT NULL AS has_ledger`);
  if (fnRead === null) return stoppedWaiting();
  const [fn] = fnRead;
  // Asked separately: a relation named in a statement is resolved when the
  // statement is parsed, whatever the AND before it would have short-circuited,
  // so a schema applied by hand — no ledger — must not be asked about its ledger.
  // Which migration the missing piece belongs to: the column is 021's, the
  // eleven-argument body 061's when 046's ten-argument one is there, 046's when
  // 032's nine-argument one is, 032's when none is. The ledger is asked about
  // that one.
  const missingMigration = !fn.labelled ? "021" : fn.ten ? "061" : fn.nine ? "046" : "032";
  if (fn.has_ledger) {
    const ledgerRead = await atStart(() => sql`SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE name LIKE ${missingMigration + "%"}) AS l`);
    if (ledgerRead === null) return stoppedWaiting();
    fn.ledgered = ledgerRead[0].l;
  } else fn.ledgered = false;
  /** Whether thoughts.embedding_model exists — the read-only modes answer without it. */
  const HAS_LABEL: boolean = Boolean(fn.labelled);
  const refusalSchema: string | null = fn.present && fn.labelled
    ? null
    : ` ${fn.labelled ? "update_thought" : "the schema"} predates migration ${missingMigration}: this pass writes the model beside every vector it stores and builds\n` +
      "  its pool from the rows not at that model, which needs thoughts.embedding_model (021) and the eleven-argument update_thought\n" +
      "  (061, carrying 046's event, 032's envelope and 018's rule — without which a pair from before the fingerprint fails on every run — and taking the lineage envelope this pass sends). " +
      (fn.ledgered
        ? `schema_migrations records ${missingMigration} as\n  applied but the schema installed is older. Re-apply the recorded migrations with the migrator: it re-runs\n  every migration, pending ones included, in one transaction, and runs 021's backfill with the operator's acceptances out of its sight, so it labels\n  from real passes alone (a paste of 021's body alone labels from the acceptances too).\n  Run it from a shell configured as this brain is, with the server and every worker stopped:\n    ${REAPPLY_COMMAND}`
        : `Apply the pending migrations first (every file through ${fn.labelled ? "061" : "021"}, in order — a plain run does exactly that; ${missingMigration} alone would not):\n    cd db && bun migrate.ts --url …`);
  /**
   * What a run would refuse on, in the order a run judges them — the job, the
   * lease, the schema — spelled once for --status, --dry-run and the run.
   */
  const refusalForRun: string | null = refusalJob ?? refusalTtl ?? refusalSchema;

  // ── Where the pass stands ───────────────────────────────────────────────────

  /**
   * How this key pools — see "The row says which model it is at" in the header.
   * poolModelFor (pass-keys.mjs, shared with preflight) names the model a
   * model's own key pools against and null for a backfill key, which pools
   * every thought. The target the rows are judged against is the KEY's model where it
   * names one — for a run that is the configured model, since a --job naming
   * another model is refused; --status answers for any key, and counts as
   * preflight does for it — and this shell's model otherwise.
   */
  const POOL_MODEL = poolModelFor(JOB);
  const BACKFILL = POOL_MODEL === null;
  // The key's model wherever it names one — an own-shape key or a suffixed one
  // (`reembed:y@1024:ctx` is a pass to y, as 021's backfill reads it) — so
  // --status for any foreign key is judged against that key's model; this shell's
  // otherwise. A run under a foreign key is refused above.
  const TARGET = parseReembedKey(JOB)?.model ?? embedConfig.embeddingModel;

  /** The pool's rules over the thoughts and this job's claim rows (poolRules, db/reembed-status.ts). */
  const rules = poolRules(sql, TARGET, BACKFILL);
  const { notAtTarget, doneButNotAtTarget } = rules;

  /**
   * What the status half (db/reembed-status.ts) reads of this run, built once
   * the key's target and the record are read. The verbs below act through it.
   * The run passes it to requeue rows at each pool, to read the counts at its
   * start and end, to read the corpus by model and the unlabelled rows at its
   * start, and to print its summary. When it finds nothing to do, the run
   * passes it to print the failed rows and preflight's note.
   */
  const ctx: StatusContext = {
    sql, job: JOB, out, err, embedConfig, target: TARGET, backfill: BACKFILL, hasLabel: HAS_LABEL,
    rules, recorded, modelChange, recordModel, refusalJob,
  };

  // ── Saying "I know" — see the header ────────────────────────────────────────

  if (RETIRE) return retire(ctx, { key: RETIRE_KEY, col, dryRun: DRY_RUN, stoppedEarly });
  if (ACCEPT_FAILED) return acceptFailed(ctx, { ids: ACCEPT_IDS, all: ACCEPT_ALL, refusalSchema, dryRun: DRY_RUN, stoppedEarly });
  // --status and --dry-run read and print, and write nothing (db/reembed-status.ts).
  if (STATUS_ONLY || DRY_RUN) {
    return printStatus(ctx, {
      statusOnly: STATUS_ONLY, dryRun: DRY_RUN, refusalForRun, switchModel: SWITCH_MODEL, follow: FOLLOW,
      retryFailed, retryFallbacks, workers: WORKERS, batch: BATCH, ttl: TTL, heartbeat: HEARTBEAT,
    });
  }

  // ── The run ─────────────────────────────────────────────────────────────────

  if (refusalForRun) return refused(refusalJob || refusalTtl ? "usage" : "tables", `\n ${refusalForRun}`);

  // The provider first, so a wrong URL or a wrong width fails before any row is
  // touched — the width check inside getEmbedding names the model and both widths.
  // The probe is the egress gate's subject too (SMD-1903): a constant with no
  // row behind it, so under terms that read the row (type:, source:) it is
  // refused where every pooled row would pass. Skipped then, and said — the
  // first row stands in — rather than blamed on the provider (first review
  // pass: the probe was called without a subject and crashed under any policy
  // that read one).
  const probeSubject = { kind: "re-embed" as const };
  const probeGate = mayLeaveBox(probeSubject, embedConfig.embeddings, embedConfig.egress);
  /**
   * Whether the provider has answered once — the probe, or a first row
   * processed to any outcome. While it has not, a row's failure that is not the
   * gate's is read as the provider's answer (a wrong width, a wrong URL) and
   * stops the run, so a skipped probe does not turn a configuration error into
   * a pool marked failed one row at a time (second review pass).
   */
  let probed = false;
  /**
   * Set by the stand-in when the provider's first answer was a failure shaped
   * like the configuration's: the workers return, the row in hand is recorded,
   * the rest stay pending, and the run exits 1 with the pending hint — not
   * `stopping`, which is the operator's Ctrl-C and exits 130 (third review pass).
   */
  let haltedByProvider = false;
  /**
   * A follower's provider outage (worker-bootstrap.ts's ProviderOutage,
   * SMD-2679 PR 4a-2b): while `reason` is set the workers stop after the row
   * in hand — it goes back to the pool unrecorded — and the follower probes
   * until the provider answers. Isolated (SMD-2641 PR 2, as extract's and
   * consolidate's since PR 1): after an outage its suspects are retried one
   * at a time, and one that errs again alone is blamed only on a probe made at
   * once — answered, its own; no answer, an outage alone, the third its own.
   */
  const outage = new ProviderOutage(undefined, undefined, true);
  /**
   * This drain retries the last outage's suspects (SMD-2641 PR 2, ProviderOutage's `isolating`): one worker, one thought
   * a claim, the pool's order, and it ends once none is left to retry, the next poll at once with every worker.
   */
  let isolated = false;
  /** The provider refused the request itself mid-pass under --follow — a key, credit, a wrong width: every worker stops, nothing is marked failed, and the run ends refused `provider` (extract-entities.ts's configError). */
  let configError = null as string | null;
  /** The probe found no answer at a follower's start: waited out after the start's other checks, so a refusal of the configuration is not held behind it (extract-entities.ts's startOut). */
  let startOut = null as string | null;
  /**
   * The gate's subject of the thought that began the outage: its probes go
   * under it when the gate refuses the probe's own, as a deny policy whose
   * terms read a row's metadata does — its call went through, so the probe's
   * constant text does too (review pass 1: the probe, refused, read as an
   * answer, and the next row was recorded failed at every cycle).
   */
  let outageSubject = null as EgressSubject | null;
  /**
   * Whether a failure reads as the configuration's — a wrong width, no
   * embedding in the reply, a body that is not JSON, a model or a route the
   * endpoint refuses (400–404), a redirect — rather than this row's or the moment's: a
   * timeout, a 408/429, a 5xx, a dropped connection and a database error are
   * all left to the row, since the probe's stand-in must not halt a run on a
   * rate limit (third review pass).
   */
  function configShaped(e: unknown): boolean {
    // 402 included (fifth review pass): a hosted provider out of credit answers
    // it, and that is the account's state, not the row's. A redirect too
    // (SMD-2908): never followed, so the base redirects every row's call.
    if (e instanceof ProviderError) return e.kind === "body" || (e.kind === "http" && ([400, 401, 402, 403, 404].includes(e.status ?? 0) || isRedirect(e.status ?? 0)));
    // The width alone is read from the words: embed.ts raises it as a plain error. A reply with no embedding is a
    // ProviderError of kind `body`, returned on above (SMD-4143: its words here never decided).
    const msg = (e as Error).message ?? "";
    return /Embedding width mismatch/.test(msg);
  }
  /** `s` cut to `n` characters, a cut marked "…", so a number cut short does not read whole (SMD-2636 PR 3b, review passes 1, 2 and 4). */
  const cutMarked = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);
  /** One embedding call of the probe's text, as a follower's start and its outage waits ask (worker-bootstrap.ts's Probe): up, out (no answer, a timeout, a 408, a 429 or a 5xx), missing (the model not served), or refused. */
  const embedProbe = async (wake: AbortSignal, subject: EgressSubject = probeSubject): Promise<Probe> => {
    try {
      await embedder.getEmbedding("reembed.ts provider probe", subject, "document", wake);
      return { state: "up" };
    } catch (e) {
      if (wake.aborted) return { state: "out", why: "the probe was stopped" };
      const why = cutMarked((e as Error).message, 300);
      if (providerDown(e)) return { state: "out", why };
      if (modelMissing(e)) return { state: "missing", why };
      return { state: "refused", why };
    }
  };
  if (!probeGate.allowed) {
    out(`  probe:     skipped — ${probeGate.reason}; the first row stands in: a configuration-shaped failure there (a wrong width, no embedding, a non-JSON body, a 400–404, a redirect) halts the run, anything else is the row's`);
  } else {
    try {
      await embedder.getEmbedding("reembed.ts provider probe", probeSubject);
      probed = true;
    } catch (e) {
      // A follower's provider not answering is waited for after the start's
      // other checks (SMD-2679 PR 4a-2b); the model not served is the start's
      // `model` (worker-bootstrap.ts's probeRefusal); any other failure the
      // provider's.
      if (FOLLOW && providerDown(e)) startOut = (e as Error).message;
      else return refused(modelMissing(e) ? "model" : "provider", `\n  The embedding provider is not usable: ${(e as Error).message}`);
    }
  }
  // The start alone (the sleep scheduler's check): through, before the first
  // write, without waiting for a provider that does not answer — said as `out`.
  if (CHECK) {
    opts.onStart?.({ ok: true, provider: startOut !== null ? "out" : "up" });
    return 0;
  }

  // The record and the pool, in one transaction — see "Changing model" in the
  // header. Nothing below is printed until it has committed, so what the
  // operator reads is what the database holds. A follower pools again at every
  // poll, since no trigger feeds this pool (SMD-2679): the data rule and the
  // rows not at the target, or every thought under a backfill key; the record,
  // the start-over and the --retry-* flags are the first pool's alone.
  type Start = { restarted: number; movedSinceDone: number; retriedFailed: number; retriedFallbacks: number; added: number; claimable: number; recorded: boolean };
  /** The model a later poll found ob1_config recording in place of this follower's: a hand-run --switch-model, say (SMD-2679). */
  let switchedTo = null as string | null;
  const pool = (first: boolean): Promise<Start | null> =>
    sql.begin(async (tx: SQL) => {
      // The record read in the pool's own transaction: a follower re-embeds to
      // the model ob1_config records, and one that moved ends it (SMD-2679).
      // The first pool too: a record written since the start's read — another
      // run's, a hand switch's — is not overwritten (review pass 1).
      let record = first && recordModel;
      if (FOLLOW) {
        const [r] = await tx`SELECT value FROM ob1_config WHERE key = 'embedding_model'`;
        if (r && r.value !== embedConfig.embeddingModel) {
          switchedTo = String(r.value);
          return null;
        }
        if (r) record = false;
      }
      // The first pool's own word on the record: --retry-failed, which recording the model subsumes, and the lines below follow it (review pass 2).
      if (first) retryFailed = RETRY_FAILED && !record;
      if (record) {
        await tx`
          INSERT INTO ob1_config (key, value) VALUES ('embedding_model', ${embedConfig.embeddingModel})
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
      }
      // Recording the model starts this pass over — its failed rows and expired
      // leases, whatever an earlier pass under the key recorded; --retry-failed
      // is subsumed. The succeeded rows are the data rule's, on every run: back
      // to the pool when their thought is not at the target, and only then.
      const restarted = record ? await requeue(ctx, tx, staleUnderThisJob(ctx)) : 0;
      // While the last outage's suspects are retried, behind them (SMD-2641 PR 2, review pass 1).
      const movedSinceDone = await requeue(ctx, tx, doneButNotAtTarget(), !!FOLLOW && outage.isolating());
      const retriedFailed = first && retryFailed ? await requeue(ctx, tx, sql`status = 'failed'`) : 0;
      // After the data rule, so a caveat row whose thought moved is counted once.
      const retriedFallbacks = first && retryFallbacks ? await requeue(ctx, tx, withCaveat(ctx)) : 0;
      // The pool (021): under the model's own key the rows not at the target — a
      // thought already at it with no row under the key needs nothing; under a
      // backfill key every thought, through 015's set-based branch, as before.
      const [{ added }] = BACKFILL
        ? await tx`SELECT enqueue_thoughts(${JOB}) AS added`
        : await tx`SELECT enqueue_thoughts(${JOB}, ARRAY(SELECT id FROM thoughts WHERE ${notAtTarget()})) AS added`;
      // enqueue_thoughts analyses only when it added rows; a requeue moves as
      // many into the pending index and would otherwise leave the statistics
      // describing the finished pass (migration 015, "Cost of a claim").
      if (restarted + movedSinceDone + retriedFailed + retriedFallbacks > 0 && Number(added) === 0) await tx`ANALYZE thought_work_claims`;
      // What a worker can claim now — pending, or a lease lapsed — read in the
      // pool's own snapshot: a poll drains on it, and a lease another live
      // worker holds is not this follower's work (review pass 1: a poll's
      // count of the whole pool outside the poll's catch, every stranded lease
      // an empty drain each poll).
      const [{ claimable }] = await tx`
        SELECT count(*)::int AS claimable FROM thought_work_claims
         WHERE work_type = ${JOB} AND (status = 'pending' OR (status = 'claimed' AND ttl_expires_at < now()))`;
      return { restarted, movedSinceDone, retriedFailed, retriedFallbacks, added: Number(added), claimable: Number(claimable), recorded: record };
    });
  if (startOut !== null) {
    // Before the CLI installs its handlers a signal ends the process; a caller's signal ends the wait. Said through a
    // caller's stamper while it lasts — the sleep scheduler's (waitAtStart).
    const waited = await waitAtStart({
      who: "the embedding provider",
      why: startOut,
      meanwhile: `pools nothing until it does; it calls ${embedConfig.embeddingModel} at ${shownBase(embedConfig.embeddings)}`,
      probe: (wake) => embedProbe(wake),
      refusal: async (p) => p.state === "up" ? null : { kind: p.state === "missing" ? "model" : "provider", line: `\n  The embedding provider is not usable: ${p.why}` },
      wake: opts.signal ?? new AbortController().signal,
      writer: { out, err },
      stamper: opts.stamper,
    });
    if (waited === null) return stoppedWaiting();
    if (waited !== "up") return refused(waited.refused.kind, waited.refused.line);
    probed = true;
  } else if (probed) {
    // The start's probe answered: said through the caller's stamper, the sleep scheduler's, whose row marks it as it
    // does each pass's (SMD-5704). The outage notice reads no wait of the scheduler's re-embed, so it reads this mark
    // for none (db/outage-notice.ts).
    await opts.stamper?.startAnswered?.();
  }
  if (stoppedEarly()) return 130;
  let start: Start | null;
  /** A follower's first pool deferred to its next poll by contention (a deadlock): the record, the start-over and --retry-* go with it (SMD-2679 PR 4a-2b). */
  let firstDeferred = false;
  try {
    // A follower's outlasts the database going away; its own null is the record moved, a stop's is said apart.
    start = FOLLOW ? await throughOutage(() => pool(true), { wake: opts.signal ?? new AbortController().signal, said: startSaid, out, err }) : await pool(true);
    if (FOLLOW && start === null && switchedTo === null) return stoppedWaiting();
  } catch (e) {
    if (FOLLOW && ["db-moment", "thought"].includes(followClassify(e))) {
      err(`  the first pool could not be written (${(e as Error).message.split("\n")[0]}) — the follower tries it again at its next poll`);
      start = { restarted: 0, movedSinceDone: 0, retriedFailed: 0, retriedFallbacks: 0, added: 0, claimable: 0, recorded: false };
      firstDeferred = true;
    } else if (FOLLOW) {
      // Anything else is no poll's to wait out: the run rejects, as extract-entities.ts's start does.
      throw e;
    } else {
    // Rolled back whole: the record still names the previous model and the pool
    // is as it was. One cause worth naming — the start-over takes the expired
    // leases another process's claim_thoughts is reaping at the same moment, and
    // the two can take them in opposite orders (a deadlock the server resolves
    // by ending one of them). Nothing is lost either way; run again.
    err(
      `\n  Could not start the pass: ${(e as Error).message}\n` +
        `  Nothing was written — the record and the pool are as they were. If another process is claiming under this key\n` +
        `  right now, its reaper and this start took the same expired leases in opposite orders; run again.`
    );
    return 2;
    }
  }
  // The record moved between the start's read and the pool's: a follower's own refusal.
  if (start === null) return refused("model-switch", `\n  ob1_config now records ${switchedTo}: this follower is configured for ${embedConfig.embeddingModel} and never switches the model.`);
  /** The first pool's own lines — the record, the start-over — said when it runs: at the start, or at the poll a deferral moved it to (review pass 1). */
  const sayRecord = (p: Start): void => {
    if (p.recorded) {
      out(`  ob1_config.embedding_model = ${embedConfig.embeddingModel} — a server configured for it now passes preflight; switch it.`);
    }
    if (p.restarted > 0) {
      out(`  ${modelChange ? "model change" : "no model was recorded"}: this pass starts over — ${p.restarted} ${BACKFILL ? "terminal" : "failed"} row(s) or expired lease(s) from before the change returned to the pool`);
    }
  };
  /** …and its --retry-* lines. */
  const sayRetries = (p: Start): void => {
    if (RETRY_FAILED) out(`  --retry-failed: ${p.recorded ? "nothing to do separately — recording the model returned every failed row under this job to the pool" : `${p.retriedFailed} failed row(s) returned to the pool`}`);
    if (RETRY_FALLBACKS) out(`  --retry-fallbacks: ${p.retriedFallbacks} row(s) succeeded with a caveat returned to the pool`);
  };
  if (!firstDeferred) sayRecord(start);
  if (start.movedSinceDone > 0) {
    out(`  ${start.movedSinceDone} succeeded row(s) whose thought is not at ${embedConfig.embeddingModel} returned to the pool — captured or edited since by a server on another model`);
  }
  if (!firstDeferred) sayRetries(start);
  const beforeRead = await atStart(() => counts(ctx));
  if (beforeRead === null) return stoppedWaiting();
  const before = beforeRead;
  // A follower's idle start prints no pool or counts lines, as extract-entities.ts's prints none.
  if (!FOLLOW || start.added > 0 || before.pending + before.claimed > 0) {
    out(`  pool: ${start.added} thought(s) added`);
    printCounts(ctx, before, "before");
  }
  // The corpus by model is the summary's: a pass the sleep scheduler drives reads none of it.
  let corpusBefore = null as Awaited<ReturnType<typeof printCorpusByModel>> | null;
  if (SUMMARY) {
    const corpusRead = await atStart(() => printCorpusByModel(ctx));
    if (corpusRead === null) return stoppedWaiting();
    corpusBefore = corpusRead;
  }
  if (opts.banner !== false) {
    const unlabelled = await atStart(() => unlabelledPooled(ctx, true, { retryFailed, retryFallbacks }));
    if (unlabelled === null) return stoppedWaiting();
    if (unlabelled > 0) err(`  ${unlabelled} of the rows to re-embed are unlabelled — nothing vouches for their model — and this pass is what labels them`);
  }

  /** The rows this run has had to do: the first pool's, then each poll's (a follower's). */
  let total = before.pending + before.claimed;
  if (total === 0 && !FOLLOW) {
    out("\n  Nothing to do.");
    if (before.failed > 0) {
      err(`  ${before.failed} failed row(s) remain from an earlier run — pass --retry-failed to try them again:`);
      await failuresAndHint(ctx);
      if (corpusBefore !== null) printPreflightNote(ctx, before, corpusBefore, judgedAsPreflight(ctx, recordModel));
      return 1;
    }
    return 0;
  }

  const toVector = (v: number[]) => `[${v.join(",")}]`;
  // `via`, the door (046's origin column) — `source` until SMD-1730, when the
  // trigger stopped reading an actor's source; the row's own stays the column.
  // A follower's writes are background work (SMD-2679 PR 4b): a vectorless row it gives a vector is audited,
  // and the sleep scheduler, which runs it, reads past a background write as it reads past the vector mender's.
  const actor = actorPayload({ name: "reembed", via: "db/reembed.ts", session: JOB, ...(FOLLOW ? { background: "reembed" } : {}) });

  let stopping = false;
  /**
   * Set by the hard stop, which has returned every worker's leases: a worker
   * writes and releases nothing more — the thought in hand is the pool's
   * again, and may already be another worker's.
   */
  let hardStopped = false;
  /**
   * Aborted by the hard stop: the embedding call in hand ends at once rather
   * than running out OB1_LLM_TIMEOUT — a sleep's wake waited on it (SMD-2679).
   */
  const onHardStop = new AbortController();
  /** The hard stop's release, once: a second hard call returns it rather than repeat the release and its line. */
  let hardRelease: Promise<unknown> | null = null;
  /** Aborted by any stop: wakes a follower's sleep between polls (extract-entities.ts's onStop). */
  const onStop = new AbortController();
  /**
   * Aborted when a drain ends for a reason of its own — the provider's outage
   * or refusal, a halt on its first answer, a worker's throw — so a worker
   * waiting at the admit gate before its claim wakes to it. `gate`, the signal
   * that wait reads, is the first stop and this, made new with each drain
   * (SMD-3379 PR 1b-1, review pass 1).
   */
  let drainEnds = new AbortController();
  let gate: AbortSignal = onStop.signal;
  /** Workers whose leases could not be returned as they ended — the database not answering — returned at the next poll (Unreturned). */
  const unreturned = new Unreturned((w) => sql`SELECT release_claims_for_worker(${JOB}, ${w})`);
  let done = 0;
  let failed = 0;
  let vanished = 0;
  let lost = 0;
  /** Thoughts whose embedding call in hand the pass's caller aborted, each set back in the queue (SMD-3379 PR 1b-2). */
  let abortedInHand = 0;
  /** Each worker's embedding call for the thought it holds, behind abortInHand (db/lease.ts's inHandCalls, SMD-3379 PR 1b-2). */
  const inCall = inHandCalls(() => detach.aborted || stopping);
  // The first stop gives back a thought whose call waits for a slot, rather than waiting out other processes' calls
  // (SMD-3379 PR 2b-1, review pass 5).
  onStop.signal.addEventListener("abort", () => inCall.abortWaiting(), { once: true });
  let beats = 0;
  /** Worker ids with leases possibly outstanding, for a forced exit. */
  const activeWorkers = new Set<string>();
  const started = Date.now();
  const lastReport = { at: 0 };

  function progress(force = false): void {
    const now = Date.now();
    if (!force && now - lastReport.at < 2000) return;
    lastReport.at = now;
    const elapsed = (now - started) / 1000;
    const rate = done / Math.max(elapsed, 0.001);
    const remaining = Math.max(total - done - failed, 0);
    const eta = rate > 0 ? Math.round(remaining / rate) : null;
    out(
      `  ${done + failed}/${total}  ${rate.toFixed(1)}/s` +
        (failed ? `  ${failed} failed` : "") +
        (eta !== null ? `  ~${eta}s left` : "")
    );
  }

  /**
   * `updated_at` is `COALESCE(updated_at, created_at)` — the expression
   * update_thought's guard compares against. Migration 001 leaves the column
   * nullable, and a row loaded around upsert_thought can carry NULL there; passing
   * that NULL as `p_if_unchanged_since` would disable the guard and let this pass
   * write a concurrent edit back to its old text.
   */
  type Row = { id: string; content: string; updated_at: Date; metadata: Record<string, unknown> | null };

  /**
   * Embed and write one thought. Returns "succeeded" — with a caveat when the
   * write fell short of what was asked and the row should say so — "failed" with
   * an error, or "vanished" when the thought was deleted after it was claimed.
   */
  /** `setBack`: its call in hand aborted by the pass's caller (abortInHand), the worker sets it back in the queue (SMD-3379 PR 1b-2). */
  /** `blamed`: a suspect retried alone, its failure the isolation's finding (blamedFailure), said once its release lands (SMD-4254 review pass 3). */
  type Outcome = { outcome: "succeeded"; caveat?: string } | { outcome: "failed"; error: string; blamed?: true } | { outcome: "vanished" } | { outcome: "abandoned" } | { outcome: "setBack" };

  async function processRow(row: Row, workerId: string): Promise<Outcome> {
    const call = inCall.get(workerId);
    const callStop = call ? AbortSignal.any([onHardStop.signal, call.abort.signal]) : onHardStop.signal;
    let current = row;
    for (let attempt = 0; attempt < 3; attempt++) {
      // The hard stop came during the re-read below: the row is the pool's
      // again, and its text is not sent (review pass 1).
      if (hardStopped) return { outcome: "abandoned" };
      // The row's own metadata is what the gate reads — source, type, topics —
      // and an egress refusal throws out of here as a failed claim (SMD-1903).
      // The hard stop aborts the call (onHardStop): its AbortError reaches the
      // worker's catch, which returns before recording or releasing anything,
      // the stop being set.
      let embedded: Awaited<ReturnType<typeof embedder.embedCapture>>;
      try {
        embedded = await embedder.embedCapture(current.content, { kind: "re-embed", metadata: current.metadata ?? undefined, content: current.content }, callStop);
      } catch (e) {
        // The pass's caller aborted the call in hand (abortInHand): set back, not failed.
        if (!hardStopped && call?.aborted) return { outcome: "setBack" };
        throw e;
      }
      // The hard stop came while the provider answered: the leases are
      // returned, so the vector is not written.
      if (hardStopped) return { outcome: "abandoned" };
      const chunks = embedded.chunks.map((c) => ({ content: c.content, embedding: toVector(c.embedding), context: c.context ?? null }));
      const [r] = await sql`
        SELECT update_thought(
          ${current.id}::uuid,
          ${current.content}::text,
          NULL::jsonb,
          ${toVector(embedded.embedding)}::vector,
          ${chunks.length ? chunks : null}::jsonb,
          ${current.updated_at}::timestamptz,
          ${actor}::jsonb,
          ${embedded.model}::text,
          NULL::jsonb,
          NULL::jsonb,
          ${chunks.length ? { chunks: chunkRecipe(embedConfig, embedded) } : null}::jsonb
        ) AS r`;
      const result = r.r as { ok: boolean; error?: string; duplicate_of?: string; fingerprint_held_by?: string };
      if (result.ok) {
        // The write is done in every case below: whatever was embedded is better
        // than the vector the row had, and under --switch-model the old one is
        // from another model. What differs is whether the claim may go terminal.
        // Two things 018 reports are not outcomes — nothing about this row's
        // vectors is in doubt — and are said once per row here.
        if (result.duplicate_of) {
          // The row's own text is also another thought's — a pair from before the
          // fingerprint. The summary lists the groups from the corpus, so that
          // count is the authoritative one (a pair's first row is never reported
          // here — nothing owned its text yet).
          errInRow(`  ${current.id}: duplicates ${result.duplicate_of} — the same text, which deduplication could not see because this row had no fingerprint; re-embedded, see the summary`);
        } else if (result.fingerprint_held_by) {
          // Another row carries this text's key under DIFFERENT text — a stale
          // fingerprint from a raw update around update_thought — so this row
          // could not take the fingerprint it should have. The key is the other
          // row's problem, and re-saving its own text fixes it.
          errInRow(`  ${current.id}: could not take its fingerprint — ${result.fingerprint_held_by} holds that key under other text (a stale fingerprint; re-saving that thought's own text corrects it)`);
        }
        // Everything the row should say about itself is collected before the
        // outcome is chosen, so a row with two things wrong records both: a
        // refusal is not lost behind a blurb failure, nor a blurb failure behind
        // a transient fallback.
        //
        // Refused outright: the head window is the provider's final answer for
        // this input, as it would be for a capture, and the row says so — as a
        // caveat on success, or appended to a failure. See "The head window,
        // recorded" in the header.
        const refused = embedded.wholeContentFellBack && embedded.wholeContentRefused
          ? `whole-content embedding refused by the provider (${embedded.wholeContentError ?? "no detail"}); the head window's vector is stored, as a capture would have stored it — --retry-fallbacks once the provider or its input limit changes`
          : null;
        const failures: string[] = [];
        if (embedded.wholeContentFellBack && !embedded.wholeContentRefused) {
          // The whole-content call failed for a reason that says nothing about
          // the next attempt — a 429, a 5xx, a dropped connection, the timeout —
          // so the head window is in the row and the claim is retryable rather
          // than final.
          // "Transiently" covers a 400 whose words do not name the length: not
          // known to be about this input, so retryable rather than final. A
          // provider that answers that 400 for every long input will fail these
          // rows on every --retry-failed; the row says what it got.
          failures.push(`whole-content embedding failed transiently (${embedded.wholeContentError ?? "no detail"}) and the head window's vector was stored — not a stated refusal of the length, so --retry-failed will try the whole content again`);
        }
        // The server stores a bare window and tells the caller; here there is no
        // caller, and a terminal claim cannot be re-run. So the new vectors are
        // written, bare, and the claim is a failure --retry-failed can revisit
        // once the metadata model behaves.
        if (embedConfig.chunkContext && embedded.contextFailures > 0) {
          // With the reasons, distinct: a metadata model slower than
          // OB1_LLM_TIMEOUT is told apart from one that answers badly.
          const reasons = embedded.contextErrors.slice(0, 3).join("; ") + (embedded.contextErrors.length > 3 ? `; and ${embedded.contextErrors.length - 3} more` : "");
          failures.push(`${embedded.contextFailures} of ${embedded.chunks.length} windows were embedded without context (${reasons || "no detail"}); the bare vectors are stored; fix the cause, then --retry-failed`);
        }
        if (failures.length) return { outcome: "failed", error: [...failures, ...(refused ? [refused] : [])].join("; also: ") };
        return refused ? { outcome: "succeeded", caveat: refused } : { outcome: "succeeded" };
      }
      if (result.error === "NOT_FOUND") return { outcome: "vanished" };
      if (result.error === "STALE_READ" || result.error === "DUPLICATE_CONTENT") {
        // Edited between the claim and the write. Re-read and embed what is there
        // now; the guard exists so the stale vector never wins. DUPLICATE_CONTENT
        // is the same event seen through a gap in the guard: updated_at is the
        // editing transaction's start time at millisecond precision, so an edit
        // that began before this worker's read and committed after it passes
        // if_unchanged_since — and the text this worker holds is then no longer
        // the row's, so 018 judges it as a change into another row's text. The
        // re-read carries the current text and the next call is unchanged.
        const [fresh] = (await sql`SELECT id, content, COALESCE(updated_at, created_at) AS updated_at, metadata FROM thoughts WHERE id = ${current.id}::uuid`) as Row[];
        if (!fresh) return { outcome: "vanished" };
        current = fresh;
        continue;
      }
      // Anything else is reported as what it is. Not an error code at all: a
      // load that inserted the same text around upsert_thought while this row
      // is fingerprinted raises a unique violation into the catch in worker():
      // failed with the constraint named, and --retry-failed then finds the
      // other row and reports duplicate_of. A CAPTURE of that text cannot do
      // this since migration 033: upsert_thought takes 018's fingerprint lock,
      // so the two are serialised and the later one is told, not refused.
      return { outcome: "failed", error: `update_thought: ${result.error}` };
    }
    return { outcome: "failed", error: "update_thought: STALE_READ or DUPLICATE_CONTENT three times in a row — the thought is being edited faster than it can be re-embedded; --retry-failed once it settles" };
  }

  /**
   * The Writer's err for lines written on a timer or an event — the heartbeat's,
   * the caller's signal's — where a throw has no caller to reject and would be
   * the host's unhandled error: it is dropped there.
   */
  const errAside = (line: string): void => {
    try {
      err(line);
    } catch {
      // Nothing awaits this line.
    }
  };

  async function worker(n: number): Promise<void> {
    // The loop is db/claim-loop.ts's (SMD-4308): the gate, the claim, the heartbeat and the leases' return. What an
    // embedding call's error means, and a finished claim's release, are below: re-embed's own, which has no pauses
    // and probes with a call its caller can abort.
    const handBack: ReleaseHost = {
      sql, job: JOB, follow: !!FOLLOW, err, hardStopped: () => hardStopped, outage, limit: 0, taken: new Set<string>(), progress,
      count: { failed: () => { failed++; }, lost: () => { lost++; }, vanished: () => { vanished++; } },
    };
    await claimWorker<Row>({
      sql, job: JOB, prefix: "reembed", n, ttlS: TTL, heartbeatS: HEARTBEAT, batch: BATCH, follow: !!FOLLOW, admit: ADMIT,
      gate: () => gate, err, errAside, outage, activeWorkers, unreturned, inCall,
      // Re-embed has no --limit.
      limit: 0, taken: handBack.taken, claiming: { n: 0 }, limitReached: () => false,
      // The provider's first answer halting the run, and a request refused, end a worker as a stop does.
      stopping: () => stopping || haltedByProvider || configError !== null,
      hardStopped: () => hardStopped, isolated: () => isolated, pollNow: () => { pollNow = true; },
      count: { lost: () => { lost++; }, vanished: () => { vanished++; }, beats: (k) => { beats += k; } },
      // A follower reads the record before each batch, not only at its poll: a --switch-model run by hand beside
      // it had the whole drain — a sleep's backlog — written at the old model after the switch (SMD-2679 PR 4b,
      // review pass 4). The batches in hand still land; the follower ends, 2, once the drain returns.
      beforeClaim: async () => {
        if (!FOLLOW) return false;
        // The follower has seen the record move, on another worker's read: this one claims nothing more, though the
        // record has moved back since and its own read would pass it. With a gate or with none (SMD-4401, SMD-4413:
        // the loop asked this after the admit gate alone, so an ungated follower's second worker drained the pool).
        if (switchedTo !== null) return true;
        const [r] = (await sql`SELECT value FROM ob1_config WHERE key = 'embedding_model'`) as { value: string }[];
        if (!r || r.value === embedConfig.embeddingModel) return false;
        switchedTo = r.value;
        // A worker waiting at the admit gate wakes to it: the follower ends now (review pass 2).
        drainEnds.abort();
        return true;
      },
      leaseReturn: {
        // A follower returns them at its next poll, where the database answers (Unreturned).
        refusedLine: (workerId, message) => `  ${workerId}: could not return its leases (${message}); ${FOLLOW ? "returned at the next poll or as the run ends, or" : "they"} expire within ${TTL} s`,
        // Unconditionally: a worker that stops for any reason — an empty pool, a signal, a database error — says what it handed back.
        saysReturned: true,
        // Whatever the Writer does with the refusal's line (review pass 2).
        inactiveWhateverTheWriter: true,
      },
      readRows: async (ids) => (await sql`
          SELECT id, content, COALESCE(updated_at, created_at) AS updated_at, metadata FROM thoughts WHERE id = ANY(${sql.array(ids, "TEXT")}::uuid[])`) as Row[],
      row: async (b, row, { workerId, hb, backFirst }) => {
        if (b.attempt > 1) err(`  ${b.thought_id}: attempt ${b.attempt} — an earlier lease on it expired`);
        let outcome: Outcome;
        if (!row) {
          outcome = { outcome: "vanished" };
        } else {
          /**
           * The call's slot waits, one count for its calls and the probe after them, so a window call still waiting
           * and the probe do not keep two (SMD-2636 PR 3b, review pass 4), on this thought's own entry: looked up
           * by the worker's id, a window call left waiting when a sibling failed told the next thought's entry it
           * ran (review pass 5).
           */
          const entry = inCall.begin(workerId);
          const callWaits = callWaitsFor(() => entry);
          try {
            // A wait for a slot on the model-call seam is not the call's time (review pass 3).
            outcome = await withCallWaits(callWaits, () => processRow(row, workerId));
            // An aborted call is no answer from the provider (review pass 2).
            if (outcome.outcome !== "setBack") probed = true;
          } catch (e) {
            if (e instanceof WriterThrow) throw e.error;
            const msg = (e as Error).message.slice(0, PROVIDER_ERROR_CHARS);
            if (FOLLOW && !hardStopped) {
              // Under --follow, a database error is read by followClassify (SMD-2679 PR 4a-2b): the database's
              // state, or the thought's. A provider error is read by worker-bootstrap.ts's `fault`, as extract's and
              // consolidate's are (SMD-2636 PR 3b). The thought is the error's only when the error names it, or
              // when the provider answers a probe right after. Otherwise the error is the provider's state and the
              // thought goes back unrecorded, or the request's and every worker stops.
              const verdict = followClassify(e);
              const rowSubject: EgressSubject = { kind: "re-embed", metadata: row.metadata ?? undefined, content: row.content };
              /**
               * The thought back to the pool unrecorded, and the follower waits for the provider: an outage begun or
               * joined, the thought a suspect or not, a suspect handed back at the pool's front. A suspect retried
               * alone that errs again (SMD-2641 PR 2) is blamed only on a probe made at once, or the one just made
               * (`probedOut`), as part of the call in hand: answered, "answered", its own; refused, the request's,
               * every worker stopped ("stop"); no answer, an outage it was alone at, and at the ALONE_OUTAGES-th
               * "alone", its own, the outage begun with no suspect. The call aborted meanwhile: "setBack".
               */
              const sendBack = async (why: string, suspect: boolean, probedOut = false): Promise<"outage" | "answered" | "alone" | "stop" | "setBack"> => {
                let blamed: "outage" | "answered" | "alone" | null = null;
                if (suspect && outage.blames(b.thought_id)) {
                  const p = probedOut ? null : await withCallWaits(callWaits, () => embedProbe(AbortSignal.any([onStop.signal, drainEnds.signal, entry.abort.signal]), probeGate.allowed ? probeSubject : rowSubject));
                  if (entry.aborted) return "setBack";
                  if (stopping) return "stop";
                  if (p?.state === "refused") {
                    stopRefused(p.why);
                    return "stop";
                  }
                  blamed = outage.blame(b.thought_id, why, p?.state === "up");
                  if (blamed === "answered") return "answered";
                  if (blamed === "alone") {
                    // No suspect made, but the thought's doing: the sleep scheduler waits it out as one (SMD-4254).
                    outage.begin(why, undefined, true);
                    drainEnds.abort();
                    outageSubject ??= rowSubject;
                    return "alone";
                  }
                } else {
                  outage.begin(why, suspect ? b.thought_id : undefined);
                }
                drainEnds.abort();
                outageSubject ??= rowSubject;
                const alone = blamed === "outage" && outage.aloneAt(b.thought_id) > 0 ? ` — alone in flight, the probe after it unanswered (${outage.aloneAt(b.thought_id)} of ${ALONE_OUTAGES} before it is recorded failed)` : "";
                err(`  ${workerId}: the embedding provider is not answering (${cutMarked(why, 160)}) — ${b.thought_id} goes back to the pool unrecorded${alone}, and the follower waits for the provider`);
                if (suspect) {
                  await backFirst(b.thought_id);
                  // Said to a caller's stamper: the sleep scheduler moves it behind the pool if it sets re-embed down
                  // at a limit or backed off (SMD-4254 review pass 3).
                  stamper?.suspectBack?.(b.thought_id);
                }
                return "outage";
              };
              /**
               * A suspect's blame, recorded as its failure (SMD-2641 PR 2): answered, or at its third outage alone.
               * `blamed`: said to a caller's stamper, whose back-off ends on it, once its release lands — said before,
               * a lost lease would end the back-off with nothing recorded (SMD-4254 review passes 2 and 3).
               */
              const blamedFailure = (sent: "answered" | "alone"): Outcome => ({
                outcome: "failed",
                blamed: true,
                error: sent === "answered"
                  ? `provider error again with this thought alone in flight, and a probe's embedding call right after answered, so this thought's: ${msg} (--retry-failed revisits it)`
                  : `provider error again with this thought alone in flight at ${ALONE_OUTAGES} outages, the probe after each unanswered, so this thought's: ${msg} (--retry-failed revisits it)`,
              });
              /**
               * The request refused itself: every row would fail the same way. Stop every worker, mark nothing, and
               * say what to fix (extract-entities.ts's configError). A refusal the probe found says the probe's words
               * first, as extract's does (SMD-2636 PR 3a, review pass 2): a deadline's own words name no refusal,
               * here or in the closing line (review pass 1). Not named `refuse`: test-engines reads every call of
               * that name in this file as one of run()'s refusals, which it returns.
               */
              const stopRefused = (probeWhy?: string): void => {
                configError = probeWhy === undefined ? msg : `a probe's embedding call was refused (${cutMarked(probeWhy, 160)}), right after ${msg}`;
                drainEnds.abort();
                // Cut words marked (review pass 1: a 402's "…up to 81" read as a number).
                err(`  ${workerId}: the embedding provider refuses the request itself (${cutMarked(configError, 200)}) — stopping every worker; nothing is marked failed`);
              };
              if (verdict === "db-end") throw e;
              // Re-embed has no pauses: a fault to pause for is an outage at once, as before.
              const read = verdict === "db-wait" || verdict === "db-moment" ? null : fault(e);
              if (read?.act === "thought") {
                outcome = { outcome: "failed", error: msg };
              } else if (stopping) {
                // A stopping pass hands every other thought back to the pool, as a transient's.
                return "stop";
              } else if (read === null) {
                if (verdict === "db-wait") err(`  ${workerId}: the database is not answering (${msg}) — this worker stops, recording nothing for ${b.thought_id}`);
                else err(`  ${workerId}: the write met the database's moment (${msg.split("\n")[0]}) — ${b.thought_id} goes back to the pool unrecorded`);
                return "stop";
              } else if (read.act === "fatal") {
                stopRefused();
                return "stop";
              } else if (read.act === "pause" || read.act === "outage" || outage.reason !== null) {
                // Another worker's outage is joined unprobed, as extract's is (SMD-2636 PR 3a, review pass 1). A
                // suspect retried alone that errs again is blamed on a probe (SMD-2641 PR 2), so a thought that
                // brings the provider down every time does not cycle through the pool for ever.
                const sent = await sendBack(msg, read.suspect);
                if (sent === "outage" || sent === "stop") return "stop";
                outcome = sent === "setBack" ? { outcome: "setBack" } : blamedFailure(sent);
              } else {
                // `probe`: a deadline with no answer, a 4xx or redirect no rule reads, an error of no known kind.
                // The probe's answer decides (probedFault): answered, the thought's (a content filter's); refused,
                // the request's; no answer, the provider's outage, the thought a suspect. The probe is part of the
                // call in hand: it counts its slot wait in the call's own count, not as the call's time; the pass's
                // caller aborting the call (abortInHand) sets the thought back; and the drain's end — another
                // worker's outage or refusal, the record moved — cuts it short, the outage joined or the thought
                // handed back. After another worker's refusal it is not made at all (review passes 1, 3 and 4: a
                // probe deaf to these held the pass, or the exit, up to a call's timeout).
                if (configError !== null) return "stop";
                const drainEnd = drainEnds.signal;
                const probe = await withCallWaits(callWaits, () => embedProbe(AbortSignal.any([onStop.signal, drainEnd, entry.abort.signal]), probeGate.allowed ? probeSubject : rowSubject));
                const act = probedFault(probe);
                if (entry.aborted) {
                  outcome = { outcome: "setBack" };
                } else if (act === "thought") {
                  // Said so, and that a retry revisits it, as extract's does (review pass 1).
                  outcome = { outcome: "failed", error: `${msg} (the provider answered a probe right after, so this thought's; --retry-failed revisits it)` };
                } else if (stopping || configError !== null || (drainEnd.aborted && outage.reason === null)) {
                  // Handed back: a stop, another worker's refusal (its words kept, not this probe's), the record moved.
                  return "stop";
                } else if (act === "outage") {
                  // A suspect: an input that brings the provider down, with a code no rule names (review pass 5).
                  // Another worker's outage cut the probe short: joined, in this call's words. Retried alone, this
                  // probe is the blame's, unanswered (SMD-2641 PR 2).
                  const outOwn = isOut(probe) && !drainEnd.aborted;
                  const sent = await sendBack(outOwn ? probe.why : msg, true, outOwn);
                  if (sent === "outage" || sent === "stop") return "stop";
                  outcome = sent === "setBack" ? { outcome: "setBack" } : blamedFailure(sent);
                } else {
                  stopRefused(probe.state === "refused" ? probe.why : undefined);
                  return "stop";
                }
              }
            } else {
              outcome = { outcome: "failed", error: msg };
              // The skipped probe's stand-in (see `probed`): the provider's
              // first answer was a failure shaped like the configuration's, so
              // it is not this row's. This row is recorded; the rest stay
              // pending rather than fail the same way in turn.
              if (!probed && configShaped(e)) {
                err(`  ${workerId}: the first row failed before any succeeded — ${msg} — read as the provider's answer, not the row's; halting so the pool is not marked failed row by row (this row is recorded failed, --retry-failed revisits it; the rest stay pending for the re-run)`);
                haltedByProvider = true;
                drainEnds.abort();
              }
            }
          }
        }
        // The hard stop returned this row's lease while it was in hand: it is
        // the pool's again, so nothing of it is released or counted here.
        if (hardStopped || outcome.outcome === "abandoned") return "stop";
        // Out of the heartbeat's set before the release goes out, so a beat in
        // flight across the release does not read the released row as lost.
        hb.held.delete(b.thought_id);
        inCall.end(workerId);
        // The pass's caller aborted the call in hand: the thought to the back of
        // the queue, the worker goes on with its next claim; a set-back the
        // database refuses leaves the claim for the finally's release (SMD-3379 PR 1b-2).
        if (outcome.outcome === "setBack") {
          const back = await setBackAborted(handBack, { id: b.thought_id, workerId, hb }, "embedding call");
          if (back === "stop") return "stop";
          if (back.gone === "deleted") vanished++;
          else if (back.gone === "lost") lost++;
          else abortedInHand++;
          return "next";
        }
        if (outcome.outcome === "vanished") {
          // The claim row cascaded away with the thought; there is nothing to
          // release. Count it so the summary adds up.
          vanished++;
          return "next";
        }
        let ok: boolean;
        let gone = false;
        try {
          // A succeeded row's last_error is its caveat — see the header.
          [{ ok }] = await sql`
            SELECT release_thought(${b.thought_id}::uuid, ${JOB}, ${workerId},
                                   ${outcome.outcome}, ${outcome.outcome === "failed" ? outcome.error : outcome.caveat ?? null}) AS ok`;
          // False has two causes and only one of them is about the lease: the
          // thought may have been deleted between the write and this call, its
          // claim row cascading away with it.
          if (!ok) {
            const [{ exists }] = await sql`SELECT EXISTS (SELECT 1 FROM thoughts WHERE id = ${b.thought_id}::uuid) AS exists`;
            gone = !exists;
          }
        } catch (e) {
          // The write to `thoughts`, if there was one, stands. The claim stays
          // this worker's until the finally below returns it to the pool, and
          // the row is then done again — the same vector twice, harmless.
          err(`  ${b.thought_id}: could not release the claim (${(e as Error).message}) — this worker stops`);
          return "stop";
        }
        if (gone) {
          vanished++;
          err(`  ${b.thought_id}: deleted while it was being re-embedded`);
          progress();
          return "next";
        }
        if (!ok) {
          // The hard stop's release beat this one to the row: not a lapse to
          // report, the caller's own stop (review pass 3); a release that
          // went through first is counted below as any is (pass 4).
          if (hardStopped) return "stop";
          // The lease expired and the row is not ours to finish; our write to
          // `thoughts`, if we made one, stands — the same vector twice at
          // worst, harmless. Counted with the rows this worker lost, not the
          // ones it finished, so the workers' summaries add up across a pass.
          err(`  ${b.thought_id}: the claim was no longer this worker's at release — its lease lapsed (no beat reached the database for ${TTL} s), it was returned by hand with release_claims_for_worker, or it failed at its last allowed expiry; the row is the pool's, another worker's, or failed now`);
          if (outcome.outcome === "failed") err(`  ${b.thought_id}: ${outcome.error} (not recorded — the row was not this worker's)`);
          else if (outcome.caveat) err(`  ${b.thought_id}: ${outcome.caveat} (not recorded — the row was not this worker's)`);
          lost++;
          progress();
          return "next";
        }
        // Recorded either way: no longer a suspect of a later outage (ProviderOutage's settled).
        outage.settled(b.thought_id);
        if (outcome.outcome === "failed") {
          failed++;
          err(`  ${b.thought_id}: ${outcome.error}`);
          // A suspect retried alone recorded failed, its own (SMD-4254 review passes 2 and 3).
          if (outcome.blamed) stamper?.blamedAlone?.();
        } else {
          done++;
          if (outcome.caveat) err(`  ${b.thought_id}: ${outcome.caveat}`);
        }
        progress();
        return "next";
      },
    });
  }

  // The pass's stop (db/lease.ts's PassStop), handed to the caller here, where
  // the script installed its signal handlers — before this a signal ends the
  // CLI at once. One while already stopping is the hard stop: the embedding
  // call in hand is aborted (onHardStop), but a database call has no bound, so
  // a worker may not reach its own finally; the release of every worker's
  // leases, from here, the CLI exiting 130 when it settles. Once: a second
  // hard call returns the first's release (SMD-2679).
  const stop: PassStop = () => {
    // After the run has returned there is no pass to stop.
    if (detach.aborted) return null;
    if (stopping) {
      if (hardRelease) return hardRelease;
      hardStopped = true;
      onHardStop.abort();
      onStop.abort();
      // Started before the line is written: a Writer that throws does not keep the leases.
      const release = Promise.all([...activeWorkers].map((w) => sql`SELECT release_claims_for_worker(${JOB}, ${w})`.catch(() => null)));
      hardRelease = release;
      err(`\n  second signal — exiting now; leases not returned in time expire within ${TTL} s`);
      return release;
    }
    stopping = true;
    onStop.abort();
    err("\n  stopping after the current thought; unfinished claims go back to the pool (again to exit now)");
    return null;
  };
  // A caller's signal is a first stop, in words that promise no second; its
  // listener goes when the run returns (`detach`, run()'s).
  const abort = () => {
    if (stopping) return;
    stopping = true;
    onStop.abort();
    errAside("\n  stopping after the current thought; unfinished claims go back to the pool");
  };
  if (stoppedEarly()) return 130;
  opts.signal?.addEventListener("abort", abort, { once: true, signal: detach });
  // Through the start: the provider answered its probe (extract-entities.ts's).
  opts.onStart?.({ ok: true, provider: "up" });
  opts.onPass?.(stop, inCall.abortInHand);

  say(`\n  ${WORKERS} worker(s), ${BATCH} per claim, ${TTL} s leases renewed every ${HEARTBEAT} s${FOLLOW ? `, then polling every ${FOLLOW} s` : ""}\n`);
  /**
   * One pass's workers, to the pool's end or a stop. A worker that throws — a
   * Writer that throws, in practice; each catches its own database errors —
   * stops the rest after the thought in hand, and the pass rejects with its
   * error once they have stopped, not while they still hold rows and the client.
   */
  const drain = async (): Promise<void> => {
    // Each drain's own end: a probe reads it too, so one left aborted by the last drain's outage would cut every
    // later probe short (SMD-2636 PR 3b, review pass 4: renewed under the admit gate alone, it cycled a thought).
    drainEnds = new AbortController();
    if (ADMIT) gate = AbortSignal.any([onStop.signal, drainEnds.signal]);
    // The last outage's suspects, while any is left to retry (SMD-2641 PR 2): one worker, one thought a claim.
    isolated = !!FOLLOW && outage.isolating();
    // Said to a caller's stamper: the sleep scheduler reads a drain not isolated as the isolation's end, which its
    // cap counts (SMD-4254 review pass 2).
    stamper?.isolating?.(isolated);
    if (isolated) err(`  retrying the last outage's ${outage.suspected} suspect thought(s) one at a time${WORKERS > 1 ? `, one worker, before the drain goes back to ${WORKERS}` : ""}; one that errs again alone is blamed only on a probe made at once`);
    const ends = await Promise.allSettled(Array.from({ length: isolated ? 1 : WORKERS }, (_, i) => worker(i).catch((e: unknown) => {
      stopping = true;
      drainEnds.abort();
      throw e;
    })));
    const thrown = ends.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (thrown) throw thrown.reason;
    progress(true);
  };
  // A follower's heartbeat (db/pass-stamp.ts): stamped after every poll and
  // re-stamped while a pass runs; a one-shot run stamps nothing. A caller's
  // stamper stands in for the row (the sleep scheduler's, PR 4b).
  const stamper = opts.stamper !== undefined ? (FOLLOW ? opts.stamper : null) : FOLLOW
    ? passStamper({
        sql, worker: "reembed", job: JOB, intervalS: FOLLOW,
        onError: (e) => err(`  heartbeat ${stampKey("reembed", JOB)} not written: ${e.message.split("\n")[0]} — ${databaseUnavailable(e) ? "the database is not answering" : "a role needs the worker grant group (INSERT, UPDATE on ob1_config)"}${stopping ? "" : "; the follower goes on"}`),
      })
    : null;
  // The follower's own row marks its provider answered where the start's probe was made and answered (SMD-5704): a
  // follower started again mid-outage has no row while it waits at its start, and this one says the wait is over.
  if (opts.stamper === undefined && probed) stamper?.answered?.("reembed");
  /** A pass under the follower's stamp: one that throws ends the run, its row saying so first (extract-entities.ts's). */
  const stamped = async (pass: Promise<void>): Promise<void> => {
    try {
      await (stamper ? stamper.during(pass) : pass);
    } catch (e) {
      await stamper?.end("failed");
      throw e;
    }
  };
  /** The database or the provider answered after a wait: the next poll runs at once, not after an interval. */
  let pollNow = false;
  /**
   * After a pass a worker halted on the provider's outage: the row says so —
   * failed, then waiting mid-pass — and the follower probes until the provider
   * answers, a stop ending the wait (waitOutProvider, whose rules are this
   * wait's, SMD-2636 PR 2).
   */
  const waitForProvider = async (): Promise<void> => {
    if (!FOLLOW || outage.reason === null || stopping || configError !== null) return;
    await stamper?.stamp("failed");
    // The carry, the refusal and the poll at once are waitOutProvider's (SMD-2679 PR 4a-2b's rules): this wait counts
    // thoughts finished or recorded failed, one call each.
    const subject = probeGate.allowed ? probeSubject : outageSubject ?? probeSubject;
    const waited = waitOutProvider({
      who: "the embedding provider",
      calls: `${embedConfig.embeddingModel} at ${shownBase(embedConfig.embeddings)}`,
      outage,
      probe: (wake) => embedProbe(wake, subject),
      settled: () => done + failed,
      pollS: FOLLOW,
      wake: onStop.signal,
      writer: { out, err },
      stamper,
      // The sleep scheduler's fixed probe on a thought's outage (SMD-4254); a follower by hand keeps the schedule.
      ...(opts.thoughtProbeMs === undefined ? {} : { fixedProbeMs: opts.thoughtProbeMs }),
    });
    const back = await (stamper ? stamper.during(waited) : waited);
    if (back === "answered") {
      outageSubject = null;
      pollNow = true;
    } else if (back !== null) configError = back.refused;
  };
  // The admit gate before the start's drain (SMD-3379 PR 1b), under the follower's stamp, so a long wait does not
  // read as a stale row (review pass 1); a stop while it waits ends the run there.
  if (total > 0) await stamped((async () => { if (!ADMIT || await admitted(ADMIT, onStop.signal)) await drain(); })());
  // A record moved under the first drain ends the follower now, as under a poll's.
  if (FOLLOW && switchedTo === null) {
    await waitForProvider();
    await stamper?.stamp(haltedByProvider || configError !== null ? "failed" : "ok");
    /** A poll's pool that failed is said once, until one is read again: it costs the poll, not the follower. */
    let saidPoolFailed = false;
    while (!stopping && !haltedByProvider && configError === null) {
      if (!pollNow) await sleepUnless(FOLLOW * 1000, onStop.signal);
      pollNow = false;
      if (stopping) break;
      // Under a gate, the leases a worker could not return go back before it, not after a wait there; one
      // the database refuses now stays for the release below, which waits the database out (review pass 7).
      if (ADMIT) await unreturned.returnWhileAnswered();
      // The admit gate before the poll's pool (SMD-3379 PR 1b), under the follower's stamp (review pass 1).
      let through = true;
      if (ADMIT) await stamped((async () => { through = (await admitted(ADMIT, onStop.signal)) !== false; })());
      if (!through) break;
      let polled: Start | null;
      try {
        // Leases a worker could not return as it ended, returned first.
        await unreturned.returnAll();
        polled = await pool(firstDeferred);
        saidPoolFailed = false;
      } catch (e) {
        // The database gone is waited out, said once, and the poll runs again
        // at once (SMD-2679 PR 4a-2b, as worker-bootstrap.ts's followedPass).
        if (databaseUnavailable(e)) {
          try {
            if (await waitForDatabase(e, { check: () => sql`SELECT 1`, wake: onStop.signal, writer: { out, err }, firstLine: true })) pollNow = true;
          } catch (refused) {
            await stamper?.end("failed");
            throw refused;
          }
          continue;
        }
        // A moment's database state — a deadlock, a lock not available, resources — costs the poll, said once
        // (followClassify's db-moment); so does its `thought`, no thought being in hand at a pool — a thought
        // deleted under the pool's insert answers 23503 (review pass 5: it ended the follower).
        const pollVerdict = followClassify(e);
        if (pollVerdict === "db-moment" || pollVerdict === "thought") {
          if (!saidPoolFailed) err(`  the pool could not be written this poll (${(e as Error).message.split("\n")[0]}) — the next poll tries again`);
          saidPoolFailed = true;
          continue;
        }
        // Anything else ends the follower, its row saying so first: a privilege
        // or a function gone (review pass 1 of PR 4a-2a), and a statement past
        // its statement_timeout, which the sleep scheduler's budget rule reads
        // (SMD-2679 PR 4a-2b: it was swallowed, each poll costing the next).
        await stamper?.end("failed");
        throw e;
      }
      if (polled === null) break;
      // The first pool, deferred by contention, has run now: its own lines.
      if (firstDeferred) {
        firstDeferred = false;
        sayRecord(polled);
        sayRetries(polled);
      }
      const work = polled.claimable;
      if (polled.added > 0) out(`  pool: ${polled.added} thought(s) added`);
      if (polled.movedSinceDone > 0) out(`  ${polled.movedSinceDone} succeeded row(s) whose thought is not at ${embedConfig.embeddingModel} returned to the pool`);
      if (work > 0 && !stopping) {
        total += work;
        await stamped(drain());
        // A worker found the record moved before a batch: the follower ends now, not a poll later.
        if (switchedTo !== null) break;
        await waitForProvider();
      }
      await stamper?.stamp(haltedByProvider || configError !== null ? "failed" : "ok");
    }
  }
  // Leases a worker could not return, returned before the run ends — every end, a refusal's too (review pass 3) — where the database answers; else they expire (Unreturned.returnAtEnd).
  await unreturned.returnAtEnd(TTL, { err });
  // The record moved under the follower: it ends, refused — its row names the
  // kind, and preflight gives the remedy (SMD-2679).
  if (switchedTo !== null) {
    if (opts.stamper === undefined) stamper?.refused?.("model-switch");
    await stamper?.end("failed");
    // Its start went through, so onStart is not told again: the row, ended here, names the kind (extract-entities.ts's mid-pass refusal).
    err(`\n  ob1_config now records ${switchedTo}: this follower is configured for ${embedConfig.embeddingModel} and never switches the model — it stops. Start it again configured for ${switchedTo}, or switch back by hand.`);
    return 2;
  }
  // The provider refused the request itself mid-pass: named on the follower's
  // own row, `provider`, as a start's refusal is (extract-entities.ts's); the
  // scheduler's row, which a driven pass stamps through, names its own.
  if (configError !== null) {
    if (opts.stamper === undefined) stamper?.refused?.("provider");
    await stamper?.end("failed");
    err(`\n  The embedding provider refused the request itself: ${cutMarked(configError, 300)}`);
    return 2;
  }
  await stamper?.end(haltedByProvider ? "failed" : "stopped");
  // A stopping pass the sleep scheduler drives reads no counts at its wake.
  if (stopping && !SUMMARY) return FOLLOW && !hardStopped ? 0 : 130;

  let after: Awaited<ReturnType<typeof counts>>;
  try {
    after = await counts(ctx);
  } catch (e) {
    // A follower stopped while the database does not answer: no counts to
    // read, and no failure of the run's (extract-entities.ts's; review pass 1).
    if (!FOLLOW || !databaseUnavailable(e)) throw e;
    err(`\n  stopped while the database was not answering: ${done} re-embedded, ${failed} failed this run; the pool's counts are not read — --status reads them once it answers`);
    return hardStopped ? 130 : 0;
  }
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  out(`\n  ${done} re-embedded, ${failed} failed, ${vanished} deleted mid-pass${lost ? `, ${lost} no longer this worker's when checked (each named above)` : ""}${abortedInHand ? `, ${abortedInHand} set back in the queue, the embedding call in hand aborted by the pass's caller, or by its stop as it waited for a slot` : ""}, in ${elapsed}s, ${beats} heartbeat(s)`);
  if (SUMMARY) {
    printCounts(ctx, after, "after");
    await printDuplicateGroups(ctx);
    if (after.fellBack > 0) await printFallbacks(ctx, after.fellBack);
    if (after.failed > 0) {
      err(`\n  failed rows (${Math.min(after.failed, 10)} of ${after.failed}) — fix the cause and re-run with --retry-failed:`);
      await failuresAndHint(ctx);
    }
    const corpusAfter = await printCorpusByModel(ctx);
    if (after.unpooled > 0) {
      // Under the model's own key: captured or edited while the pass ran, by a
      // server on another model — the rows say so (021), and a re-run takes exactly
      // them. Under a backfill key every capture made meanwhile is unpooled,
      // whatever model it is at, and nothing about the server follows from it.
      err(
        BACKFILL
          ? `\n  ${after.unpooled} thought(s) captured while the pass ran have no row under this job; re-run to pool them.`
          : `\n  ${after.unpooled} thought(s) are not at ${TARGET} and have no row under this job — captured or edited while the pass ran\n` +
              `  by a server on another model, by one older than 021 (no label), or through a fallback that stores no vector. Switch or upgrade the\n` +
              `  server if that is what it was, then re-run: the pool takes exactly them.`
      );
    }
    printPreflightNote(ctx, after, corpusAfter, judgedAsPreflight(ctx, recordModel));
    if (after.claimed > 0) {
      err(
        `\n  ${after.claimed} row(s) are still leased — by another process running this job, or left by a worker that failed.\n` +
          `  They return to the pool when their leases expire (within ${TTL} s of the holder's last heartbeat); re-run then, or watch --status —\n` +
          `  which names each holder. A dead one's rows: ${leaseRelease(JOB)}.`
      );
    }
    if (after.pending > 0 && !stopping) {
      // Every worker stopped before the pool was empty — a database error each
      // (their messages are above), or the provider's first answer was a
      // configuration-shaped failure — and handed its leases back. Not done.
      err(`\n  ${after.pending} row(s) are still pending: every worker stopped before the pool was empty${haltedByProvider ? " — the provider's first answer was a failure (above); fix it, then --retry-failed and re-run" : ". Re-run"}.`);
    }
  }
  // A follower stopped exits 0, unless hard-stopped — a signal's 130 (extract-entities.ts's).
  return stopping ? (FOLLOW && !hardStopped ? 0 : 130) : after.failed > 0 || after.claimed > 0 || after.pending > 0 ? 1 : 0;
}

if (import.meta.main) {
  const cli = commandLine("reembed.ts", FLAGS, { hints: HINTS });
  const url = databaseUrl(cli.value("url"));
  // Background calls held to their share, once for the process (SMD-3379 PR 2b-1): a local model server's by default (PR 2b-2b), OB1_BACKGROUND_SLOTS' own, or none under `off`.
  installBackgroundSlots({ url, raw: process.env.OB1_BACKGROUND_SLOTS, modelSlots: process.env.OB1_MODEL_SLOTS });
  const workers = cli.int("workers", { absent: 2, min: 1, max: MAX_WORKERS });
  const batch = cli.int("batch", { absent: 8, min: 1, max: MAX_BATCH });
  const modes = {
    // Bare, 15 s; absent, no following (extract-entities.ts's).
    follow: cli.has("follow") ? cli.int("follow", { absent: 0, bare: 15, min: 1 }) : undefined,
    status: cli.has("status"),
    switchModel: cli.has("switch-model"),
    retryFailed: cli.has("retry-failed"),
    retryFallbacks: cli.has("retry-fallbacks"),
    acceptFailed: cli.has("accept-failed") ? cli.values("accept-failed") : undefined,
    all: cli.has("all"),
    retire: cli.value("retire"),
  };
  // The modes' rule before the client, where the script refused it: a URL
  // Bun's client rejects still meets it first. run() refuses through the same
  // function.
  const mode = modeProblem(modes);
  if (mode !== null) {
    console.error(mode);
    process.exit(2);
  }
  // --ttl and --heartbeat as the numbers they read, judged by run() where the
  // script judged them — after the embedding configuration — so a command
  // breaking two rules is refused for the one it always was.
  const lenient = (flag: "ttl" | "heartbeat") => (cli.has(flag) ? numberIn(cli.value(flag) ?? "") : undefined);
  // One connection per worker and a spare (run()'s rule), opened lazily: a
  // refusal before the first query opens none.
  const sql = openSql(url, { max: workers + 1 });
  // The signal handlers go when run() settles: a signal while the door closes
  // the pool and flushes ends the process, as one before the pass does.
  let uninstall = () => {};
  await closeThenExit(sql, async () => {
    return run({
      sql, url, workers, batch, ttl: lenient("ttl"), heartbeat: lenient("heartbeat"),
      job: cli.value("job"),
      ...modes,
      dryRun: cli.has("dry-run"),
      onPass: (stop) => { uninstall = stopOnSignals(stop); },
    }).finally(() => uninstall());
  });
}
