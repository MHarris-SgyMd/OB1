# 721. One start for the claim passes' run(), `passRun` in `db/claim-loop.ts` — consolidation, entity extraction, re-embed and re-tag no longer each keep a copy, and re-tag's drifted refusals now read as the others' (SMD-4727)

**What changed.**

- **`db/claim-loop.ts`** gains `passRun(opts, pass)`, the start each claim pass's run() made. It refuses the options in one order: a blank value, the URL, the pass's numbers, the pass's own refusals, session settings beside a caller's client, the caller's client itself (a reserved connection or a transaction's handle, then a pool narrower than the workers and a spare), and the worker key beside a client with no URL. Each refusal is said, reported to `onStart` as `usage`, and returns 2 before anything is opened. Next, a run that writes under a signal already aborted says the pass's line and returns 130, as before. `onStart` is not told. A run that only reads reads on. Then it opens a client unless the caller gave one. It runs the pass's body with `onStart` heard, ends a follower's own heartbeat row on a refused start (SMD-3214), and closes the client it opened. Each pass gives what is its own:
  - its script name, which begins each refusal, and its worker name for the heartbeat row;
  - its flags, their hints and the options whose blank value is refused;
  - its numbers, read as before (`numbers()` stays in each engine, as the ticket asks);
  - its own refusals, at one point after the numbers: consolidate's review flags and then `check`'s rule, re-embed's modes and then `check`'s rule, re-tag's `--job` shape and then `check`'s rule, and extraction's `check` rule alone;
  - `writes`, whether the run writes. A run that writes stops under an aborted signal, and resolves the worker key where the pass takes one; a read reads on. All four count `--status` and `--dry-run` as reads. Consolidate also counts a listing or `--stale` as a read, and a decision as a write;
  - `workerKey`: false for re-embed, which resolves no worker key;
  - `stopped`, the line a run that writes says under an aborted signal: a decision's own in consolidate, `--retire`'s and `--accept-failed`'s in re-embed;
  - `refusedJob`, the job whose row a refused follower ends. Re-tag returns none for a key no reader takes, as its `heartbeatKeyCarried` gate did;
  - its body, the engine's `xWith`.
- **`printFailures(sql, job, err, limit)`** in `db/claim-loop.ts` lists a pass's failed rows, the latest first, and returns how many it listed. The four engines' copies are gone. Re-embed keeps its hint after the rows in `failuresAndHint`. Its copy read `worker_id` and never printed it, so the shared query leaves the column out.
- **`db/consolidate.ts`, `db/extract-entities.ts`, `db/reembed.ts` and `db/retag.ts`**: each `runPass` is now a call to `passRun`, and each drops the imports only its copy used.
- **`db/lease.ts`**'s header says four claim passes share the lease rule, `retag.ts` among them. It said three consumers of migration 015's table. The subject sweep claims from that table too, but sizes no lease by the rule. Every other place that counted three claim passes or workers sharing `lease.ts`'s rules, its `admit`, its `inHandCalls` or its `reportLost` now says four, or names them. Those places are `lease.ts`'s `inHandCalls` and `reportLost` comments, comments in `consolidate.ts`, `extract-entities.ts` and `reembed.ts` (four places), three paragraphs of `db/README.md` and one comment in `db/test-live.ts`. Migration 031's comment still says three; that was true when the comment was written. Counts of three workers that mean a run's `--workers 3` are left as they are.
- **`db/test-engines.ts`** gains:
  - a section for re-tag's start: a narrow client, a reserved connection and a transaction's handle, the worker key beside a client for a run but not for `--status`, an aborted signal for a run but not for `--status`, `check` refused before a narrow client, and the caller's client never closed. No suite held re-tag's client refusals before;
  - a row for each of the four engines: session settings beside a reserved connection are refused in the one sentence, before the handle's refusal;
  - a row for re-embed: a run that writes, with a worker key and a client and no URL, passes the start. Re-embed's earlier row used `--dry-run`. A dry run resolves no key in any pass, so that row could not tell re-embed from the others;
  - `claim-loop.ts` held to the engines' census (no exit, no process listener, no argv read, no console call), since the start that writes through the default writer now lives there;
  - rows for `printFailures`: each row on stderr, `(no error recorded)` for none, the count it returns (which decides re-embed's hint), and the job and limit it asks for. Before, no suite held the count that decides re-embed's hint, or the limit. The hint's own words are still held by no suite;
  - a row for each pass that resolves a worker key (consolidate, extraction, re-tag): a run that writes, with a worker key and a URL beside a caller's client, passes the start, since the key resolves on the URL. No suite held that the key is refused only with no URL;
  - rows that drive `passRun` itself, with a pass of the suite's own and a client that records each statement. A follower refused at its start ends its own row, under its job's key, with the kind and its interval. No row is ended under a caller's stamper, for `check`, `--status` or `--dry-run`, with no follow, where `refusedJob` names none, when the body refused nothing at its start, or when the run did not end 2. A narrow client under an aborted signal is refused, not stopped. A URL of white space is read as none;
  - rows for each pass's own hooks. A follower refused at its start ends the row its `--job` names, where that `--job` names another model than the run's own; consolidate, which takes no `--job`, ends the row under its pass's key. Extraction's and consolidate's `check` rules, and `check` beside `--dry-run` or a listing, are each refused as the start's `usage` before connecting. Re-tag's `--job` shape is refused before `check`, and a blank `--job` is refused in the scanner's words. Extraction and re-tag read `--dry-run` as a read. Most of these behaviours were held by no suite on main either; the hooks that now carry them are this change's.

**Departures from the ticket.**

- **In `claim-loop.ts`, not a new `pass-run.ts`.** The ticket allowed either. Both images that run the passes already copy `claim-loop.ts` (`server-portable/Dockerfile` and `deploy/orchestration/runner.Dockerfile`), and `.dockerignore` already allows it. A new file would have needed all three lists changed, for no gain.
- **One census row's condition changed.** test-engines held each engine to name `consoleWriter` at least once, as its default writer. The default now lives in `passRun`, so the row also passes an engine whose `runPass` returns `passRun(opts, {…})`. The new census rows over `claim-loop.ts` hold the default there. The rows that drive each engine's refusals are unchanged.
- **Re-tag's `check` rule moved too.** The ticket named the session refusal's position. Re-tag also checked `check` after the caller's client, where the other three check it before. Re-tag's rule now sits at the point the pass's own refusals take. A run with both problems is now refused for `check`.
- **`check`'s sentence stays each engine's.** The four differ in a word or two ("a follower's start", "a follower run's start", "no review"). The ticket did not ask to make them one.

**Held.**

- **The ticket's Verify:**
  - The test-engines rows that drive each engine's run() refusals pass unchanged: 800 of 800 assertions, with the new rows. test-cli passes. test-live runs on the pull request's CI.
  - In non-test `db/*.ts`, `typeof handle.release` appears once, in `claim-loop.ts`.
  - The ticket's mutant, the pool-size guard dropped from `passRun` (S1 below), fails a row for each engine and one of `passRun`'s own: five rows.
- **`bunx tsc --noEmit`** passes in `db/` and `scripts/`, and `scripts/check-consistency.ts` passes.
- **Mutants:** test-engines catches all 39. "Throws" means the suite stops at a row's query, which fails it.

  | Id | Mutant | test-engines |
  |---|---|---|
  | S1 | the pool-size guard dropped (the ticket's) | 5 rows |
  | S2 | the reserved-connection and transaction-handle guard dropped | 5 rows |
  | S3 | the worker-key refusal dropped | throws |
  | S4 | `workerKey` ignored, so re-embed is held to the key | 1 row |
  | S5 | an aborted signal stopping a read too | 5 rows |
  | S6 | the session refusal dropped | 5 rows |
  | S7 | the blank-value refusal dropped | throws |
  | S8 | the pass's own refusals dropped | throws |
  | S9 | the worker key asked of a read too | 4 rows |
  | S10 | a refusal not reported to `onStart` | 8 rows |
  | S11 | the URL rule dropped | throws |
  | S12 | the session refusal moved after the client's checks, before the abort | 4 rows |
  | S13 | the worker key refused beside a URL too | 3 rows |
  | P1 | `printFailures` returning 0, so re-embed's hint is never said | 1 row |
  | P2 | `printFailures` ignoring its limit | 1 row |
  | G1 | the follower's row ended under a caller's stamper | 1 row |
  | G2 | …for `check` | 1 row |
  | G3 | …under `--status` or `--dry-run` | 2 rows |
  | G4 | the row's interval a constant (1) | 1 row |
  | G11 | the row's interval the constant 120 | 1 row |
  | G5 | a `refusedJob` of none ended all the same | throws |
  | G6 | the abort read before the client's refusals | 1 row |
  | G7 | a URL of white space read as one | 1 row |
  | G8 | `printFailures` oldest first | 1 row |
  | G9 | the body given the caller's options, not `heard` | 5 rows |
  | G10 | the row's kind always `usage` | 1 row |
  | H1 | extraction's `check` rule dropped | 2 rows |
  | H2 | extraction's `check` rule without `--dry-run` | 1 row |
  | H3 | extraction's `--dry-run` counted a write | 1 row |
  | H4 | extraction's `refusedJob` ignoring `--job` | 1 row |
  | H5 | consolidate's `check` rule dropped | 2 rows |
  | H6 | consolidate's `check` rule without a review | 1 row |
  | H7 | re-embed's `check` rule without `--dry-run` | 1 row |
  | H8 | re-embed's `refusedJob` ignoring `--job` | 1 row |
  | H9 | re-tag's `--dry-run` counted a write | 1 row |
  | H10 | re-tag's `check` rule before its `--job` shape | 1 row |
  | H11 | re-tag's blank `--job` not checked | 1 row |
  | H12 | re-tag's `refusedJob` ignoring `--job` | 1 row |
  | R1 | main's `retag.ts` against the new rows: its two refusals' wording, `check` read after the client, the session refusal read after the handle | 4 rows |
- **Held by test-live alone.** test-engines passes with each of the following broken: re-tag's `heartbeatKeyCarried` gate (its follower rows); session settings not passed to `openSql` (re-tag's `application_name` row); and consolidate's body told every run writes (its row on the worker's agent). test-live's rows hold them, and test-live runs on the pull request's CI.
- **Held by no suite.** A pool `passRun` opens with no spare, and a client it opened left unclosed. Neither shows to a suite without Postgres, and no test-live row counts a run's connections or its closes. Each was so on main. Two more mutants change nothing a caller can reach: `?? 10` for a client with no `max` (a Bun client always has one), and a stamper of `null` read as none (no caller passes one).

**Tidied while the files were open.** Two tidy readers, one on the code's comments and one on this record and `db/README.md`'s three edited paragraphs, each in its own copy:

- **Comments:** 20 items in `claim-loop.ts`, `consolidate.ts`, `retag.ts` and `test-engines.ts`. `passRun`'s docblock now names the step after the body, where a refused follower's row is ended, and what the caller's client is checked for. `PassRun`'s `refusal` names which pass owns each refusal, and `body` says what `heard` and the signal are. Re-tag's `refusedJob` comment, a fragment, is a sentence. Each file says the same code as before.
- **This record and the README:** 18 items that split long sentences, name the subject where "it" was unclear, and use one name for each pass. Every number, code span, quoted span and table row is as before. The README's two lines this change had grown past the file's width are rewrapped.
- **Three more, from the readers' notes:** the boyscout row above; `lease.ts`'s "the other two", which now follows four passes, names `extract-entities.ts` and `consolidate.ts`; and `claim-loop.ts`'s header says re-tag runs the shared loop too.
- **Left as they are:** a re-tag test row's message that ends "(its copy left the reason out)", since row messages are code; and the README's "the third consumer", which counts the order the passes were written in.

**Not taken.** `retag.ts` is not in test-engines' `ENGINES`, so the engines' census (no side effect at import, no console write past the Writer) has never read it. That was so before this change too. SMD-5172 adds it.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Comments in `consolidate.ts`, `extract-entities.ts` and `reembed.ts` (four places) still said three consumers share the lease rule, the count the ticket fixed in `lease.ts` | cold-read | each says four claim passes, 226c546f6 |
| 1 | `lease.ts`'s new sentence said four consumers of migration 015's table, where the subject sweep claims from it too without the lease rule | cold-read | it says the four claim passes that size a lease by the rule, 226c546f6 |
| 1 | `passRun`'s JSDoc and the record listed an aborted signal among the refusals reported to `onStart` that return 2, where it returns 130 and tells `onStart` nothing, as on main | run-it | both say so apart from the refusals, 226c546f6 |
| 1 | The record said the session refusal moved after the client's checks fails 5 rows: that mutant dropped the refusal. Moved, it fails the four new rows | mutant | the mutant moved and named apart; the record gives both counts, 226c546f6 |
| 1 | `PassRun`'s JSDoc said the script's name begins every refusal of the start, and that a run that writes resolves the worker key, where re-embed resolves none | cold-read | each says which, 226c546f6 |
| 1 | Re-embed's blank-value comment was a fragment once its sentence moved, and `claim-loop.ts`'s header said `passRun` closes the client, where it closes only one it opened | cold-read | both reworded, 226c546f6 |
| 2 | `printFailures` now returns the count that decides re-embed's hint, and no suite held it: returning 0, or ignoring the limit, passed every suite | mutant | rows for its lines, its count, its job and its limit; mutants P1 and P2, 226c546f6 |
| 2 | `lease.ts`'s `inHandCalls` comment, three paragraphs of `db/README.md` and a `test-live.ts` comment still counted three claim workers, where re-tag takes the lease rule, `admit` and `inHandCalls` too | cold-read | each says four claim passes, and the record says where, 226c546f6 |
| 2 | Eight seams pass test-engines broken and are held by test-live alone, and the record did not say which | mutant | the record lists them under Held, 226c546f6 |
| 2 | The census row read `passRun(` anywhere in an engine's code, a string included, as its start | cold-read | it reads `return passRun(opts, {`, 226c546f6 |
| 2 | `passRun`'s comment said a URL beside a caller's client is the worker key's, where re-embed resolves no key; and the header's sentence on `printFailures` ran long and read badly | cold-read | both reworded, 226c546f6 |
| 3 | The record listed the worker key refused beside a URL as held by test-live, where no suite held it: dropping `noUrl` from the rule passed every suite, and no test-live row gives a writing run a client, a URL and a key | mutant | a row for each pass that resolves a key; mutant S13 fails the three; the Held list drops the item, 226c546f6 |
| 3 | The record said test-engines catches all 15 mutants above a list of 14; the 15th was the ticket's, given apart | cold-read | the count says which, 226c546f6 |
| 3 | The record said no suite held re-embed's hint before the new `printFailures` rows, which read as though one holds its words now; they hold the count that decides it | cold-read | the sentence says the hint's words are still held by none, 226c546f6 |
| 4 | The record listed the follower's row ended under the scheduler's stamper as held by test-live, where no row holds it: the scheduler's refused-pass row reads the exit and the log, never the row | mutant | rows that drive `passRun` with a recording client end the row only where it is the follower's own; mutants G1 to G5, G9 and G10, 226c546f6 |
| 4 | Each pass's hooks left seams no suite held: re-embed's `refusedJob` ignoring `--job`; extraction's and consolidate's `check` rules, and parts of re-embed's; `--dry-run` as a read for extraction and re-tag; re-tag's own order and blank `--job`; the abort's place; a URL of white space; `printFailures`'s order. Most were unheld on main too | mutant | a row for each; mutants G6 to G8 and H1 to H12, 226c546f6 |
| 4 | The review table named mutants P1, P2 and S13 that the record's list never labelled | cold-read | the mutants are a table with their ids, 226c546f6 |
| 5 | Re-tag's `--job` row differed from the run's own key only by the tag prompt's version: at version 2, a `refusedJob` ignoring `--job` passed it | mutant | the row's `--job`, and re-embed's, name another model; with the prompt at version 2 the mutant fails the row, 226c546f6 |
| 5 | Every follower row used an interval of 120, so a row's interval hard-coded to 120 passed | mutant | the rows use 97; mutant G11, 226c546f6 |
| 5 | The new `check` rows let a run past its start throw out of the suite, and checked neither `onStart` nor the connections | mutant | each row catches its run, and checks `usage` and no connection; mutants H1, H2 and H5 to H7 fail rows, 226c546f6 |
| 5 | Late rows matched three keys by prefix where each is exact, copied the throwing client four times, shared one row's output with the next, and had no section header | cold-read | exact keys, one `stubClient`, an array of its own, the file's headers, 226c546f6 |
| 5 | `lease.ts`'s `reportLost` comment still said three loops share it | cold-read | it names claim-loop.ts's loop, which all four passes run, and consolidate's own, 226c546f6 |
| boyscout | The record said a run that writes resolves the worker key, where re-embed resolves none (review pass 1 had fixed the same words in `PassRun`'s JSDoc), and that only three passes read `--status` and `--dry-run` as reads | cold-read | it says where the pass takes a key, and that all four read both as reads |
