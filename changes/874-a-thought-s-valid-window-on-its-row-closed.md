# 874. A thought's valid window on its row, closed by a supersession through a queue and a sleep pass (SMD-2011)

PR 1 of SMD-2011's three: migration 179, sleep's window pass, preflight's `window pass` row and its remedy tails, and the tests.
- PR 2 is the reads: a closed window labelled by default, a `valid_now` flag and a `valid_at` read, each saying how many rows it hid, and `thought_validity` reading the window.
- PR 3 is the stated window, as an argument of `capture_thought` and `update_thought`.

**Why.** A `supersedes` pointer (025) says one thought replaced another, and the reads label the older one. Nothing says when it stopped holding, so nothing can say what the brain held true at a time. 046 gave the write event a valid window; no writer fills it (0 of 17,259 events on the stable brain), and the row had none.

**The maintainer's decisions.**
- **2026-10-14:** the window lives in columns on `thoughts`, and the read's parameter is `valid_at`.
- **2026-12-21, at the plan:**
  - three PRs;
  - the LongMemEval measurement moves to SMD-5612, which waits on SMD-1302;
  - a bare zone abbreviation is refused at the core operation (PR 3);
  - the existing pointers are backfilled.
- **2026-12-21, at this PR's design:** the window closes through a queue and a sleep pass, not inside each writer. Closing it in a pointer write locks the older thought, and that crosses 104's lock order (SMD-3046). Deleting B (B supersedes A) would lock B and then wait on A, while another key's edit of A locks A and its lapse waits on B. Main cannot reach that cycle today. Declined: the pass plus an immediate `NOWAIT` close, and closing inside every writer.

**What it adds (migration 179).**
- **The columns.** `thoughts.valid_from` and `valid_until`, both nullable.
  - A NULL start is unknown, read as `created_at` (the ticket's Work 6).
  - A NULL end is open.
  - A check refuses a window that ends before it begins.
- **The log.**
  - An update that moves either column records `{before, after}` in its diff, and a capture records the value it sets.
  - The audit trigger (060's, carried whole) adds both columns to the diff it derives, so a raw write of the window is an event, and its check holds a projected row to the event's window.
  - The projector (060's, carried whole) writes both from the diff, so a fold rebuilds them.
  - 046's `thought_audit.valid_from` and `valid_until` stay what a writer declared about its own text; the diff says what the row became.
- **The queue.** `ob1_window_queue` takes a plain `INSERT` with no unique key, so a writer never waits on it. The trigger `thoughts_window_queue` queues the thought a pointer names when the pointer is set, moved, cleared or its row deleted, and when the naming row's start moves; it also queues a pointed-at thought whose own start moves. It reaches every writer: the write functions, the lapse, raw writes, 025's `ON DELETE SET NULL` and a fold.
- **The rule.** `ob1_window_close_of` gives the earliest start among the thoughts naming the thought, never before the thought's own start, or NULL when no pointer names it.
- **The pass.** `ob1_close_windows(limit)` takes queued rows with `SKIP LOCKED` and deletes them as it takes them, with every other row naming a thought it took, so a thought queued many times (a delete's cascade queues it once per pointer) holds up nothing behind it.
  - It marks its own events background `windows`, over whatever actor its caller set, and gives the caller's actor back.
  - It locks each thought's row with `SKIP LOCKED`. A row another transaction holds is queued again at the time it was first queued, never waited on, so a row held for ever ages into preflight's warning.
  - Where the rule differs from `valid_until`, it appends an update event whose diff is the window alone and projects it.
  - The event leaves the row's `updated_at`, the projector keying on the pass's mark, so a client's `if_unchanged_since` does not read stale for a close. A raw or stated window write moves it, as any edit does, and a fold matches the live row either way.
  - It does move the thought's newest audit seq. So SMD-3900's revalidate answers a thought superseded since as unmoved until the pass closes its window, then moved (the maintainer, 2026-12-21: a close is a real change to the thought's record).
  - It returns `taken`, `thoughts`, `closed`, `reopened`, `moved`, `unchanged`, `gone`, `held` and `queued`.
- **The backfill.** The migration queues every thought a pointer names.

**Sleep.** `sleep.ts` runs the pass at each idle poll and at each period's start, up to ten calls of 500 rows, on a connection of its own.
- Its events carry no key's name and are marked `background: "windows"`, so they pause nothing.
- It prints `[windows] … closed, … reopened, … moved; … queued` only when it moved a window.
- An empty queue is read on the scheduler's own pool, so an idle poll opens no connection.
- At its start it checks that its role holds what the pass takes, and says once when it does not (review pass 1).
- A refused privilege or a missing function ends the pass for the process, and the message names the grant: every group, as sleep's other steps want. Any other failure is tried again after ten minutes.
- A dry run writes nothing.

**Preflight.**
- **The `window pass` row** checks that the audit trigger and the projector hold 179's sentinels and that the queue trigger stands, and reports what the queue holds and how old its oldest row is. It warns when the oldest row is a day old: sleep is not running, its pass stopped, or one period has held it that long. A queue this role may not read (42501) is the worker group's, said and not warned; any other read failure warns.
- **The remedy tails.** Every remedy that names 060 (046's, 055's, 060's and 042's delete remedy) now names 179 last, where 179 stands and the ledger, if read, records it. 060 applied by hand alone puts back a trigger and a projector that drop the window.
- **The `write privileges` row** names the queue's `INSERT` among the capture group's, with its `GRANT` and the pointer writes a role without it fails.

**Grants.**
- The capture group gains `INSERT` on `ob1_window_queue`. The trigger runs as the writer; a write that queues nothing returns before its insert, so only pointer writes and deletes of a row holding or named by a pointer need it.
- The worker group gains `SELECT, INSERT, UPDATE, DELETE` there, for the pass (its `FOR UPDATE SKIP LOCKED` needs `UPDATE`).
- 179 carries both to the roles that already hold the groups (every role inserting into `thoughts`, every role deleting work claims), as 140, 153, 174 and 176 carry theirs, so no role needs `--grant` again.

**`thought_changes`.** A window event reads "valid window (valid_until)", not "restated — no field changed".

**Not here.**
- The reads (PR 2).
- The stated window and how it combines with a close (PR 3). Until then the pass owns `valid_until`, and a raw write's stated end is replaced when its thought is queued.
- The measurement (SMD-5612).
- What PR 2's reads must define (review pass 3, a comment on SMD-2011):
  - valid time, not when a supersession was accepted, is what `valid_at` reads, so a pointer onto a newer thought leaves it a window of no length;
  - a window lags its pointer until the pass runs, so the valid-now control holds only once the pass has run;
  - the earliest superseder closes the window while 068 names the newest;
  - window events carry the pass's transaction time.

**Tests.** test-schema [162] holds:
- the shape, the comments and the sentinels;
- a pointer set by a capture, by `update_thought`, by a reviewer's accept and by a raw write, each queueing the older thought, which the pass closes at the earliest start;
- the close moving when the earliest pointer goes, and reopening on an unlink, on the lapse of a capture-scoped pointer and on a delete of the newer thought;
- the clamp to a thought's own start;
- a re-point reopening the thought it left, and a start's move (a superseder's `created_at` or `valid_from`, the thought's own) moving the close;
- a close leaving `updated_at`, a raw window write moving it and a replay of that write stamping the same time, and a replay of a window event rebuilding the window;
- the window lagging its pointer until the pass;
- each close as an event whose diff is the window alone, under the caller's actor with the pass's mark;
- a raw write of the window as an event, and a capture's window projected;
- the window check;
- a capture naming no pointer needing no grant on the queue, a pointer capture refused without it, and 179's grants carried;
- a row another transaction holds queued again at its first time, without the pass waiting;
- a thought queued many times taken whole, so the next call closes a window queued after it;
- a pass run under another actor marking its events, leaving `updated_at` and giving the actor back;
- a gone thought counted;
- the limit refused out of range;
- the backfill queueing every thought a pointer names, and a re-apply moving no window.

test-schema [3] counts twelve columns on `thoughts`. test-preflight holds the `window pass` row's three states, the remedies naming 179 last and the `write privileges` row's queue line, and test-server the change line.

**Tidied while the files were open.** After the third pass, three tidy readers by slice: comments and docs that a later pass had made stale, [162]'s repeated queries named once, and test messages naming what their rows assert; no behaviour changed (the migration's code is the same token for token, and every saved mutant still fails [162]).

**Review passes**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | Main's v2.4.0 cut took 177, 178 and test-schema [161]: renumbered to 179 and [162] | cold-read | renumbered |
| 1 | The pass's `FOR UPDATE SKIP LOCKED` needs `UPDATE` on the queue, which no group granted: a `--grant` role's pass failed while preflight read ok | cold-read, walkthrough | the worker group's `UPDATE`, sleep's start check, the carried grant |
| 1 | The trigger's insert ran, and was privilege-checked, on every write: a role granted before the file could not capture at all | cold-read, walkthrough | returns before the insert when nothing is queued; 179 carries both grants |
| 1 | `thought_changes` read a close as "restated — no field changed" | cold-read, walkthrough | the renderer names the window |
| 1 | A close moved `updated_at`, so a guarded edit after it read stale | cold-read, walkthrough | a window-only event leaves `updated_at` |
| 1 | Six mutants survived [162]: a re-point, a `created_at` move, the row's own start, a replay, `=` for `IS NOT DISTINCT FROM`, the `valid_from` rule | mutant | a row each in [162] |
| 1 | The `window pass` row read ok over a queue nothing drained, and told a server role to take the worker group | cold-read, walkthrough | warns at a day; an unread queue said, not warned |
| 2 | Pass 1's `updated_at` rule keyed on the diff: a raw window write moved `updated_at` live and not in a fold, and a stated window (PR 3) would not move it | cold-read, run-it | keyed on the pass's background mark |
| 2 | A close moves the thought's version seq, so revalidate answers moved after the pass | cold-read | decided (maintainer): it moves; revalidate's header and this record say so |
| 2 | The row read every queue read failure as "not read by this role", and its remedy and sleep's named worker and capture, short of what sleep wants | cold-read, run-it | 42501 alone reads so; the remedies name every group |
| 3 | A thought queued many times (a delete's cascade, once per pointer onto it) held the rows behind it: 100,000 repeats put a window 201 calls back | run-it | the pass takes every row naming a thought it takes |
| 3 | A row held for ever was queued again at now(), so preflight's age never reached a day | run-it | queued again at its first time |
| 3 | The pass used its caller's actor: run by hand, its closes moved `updated_at` and woke sleep | run-it | the pass marks its own events |
