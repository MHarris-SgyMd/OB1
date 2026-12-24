# 744. One reading of a database error, and one plain-object check, across the server (SMD-4733)

**What changed.**

- **`server-portable/sqlstate.ts`** is a new leaf module: it imports nothing. None of its functions throws, whatever was thrown and whatever name is passed. It exports:
  - `sqlState(e)`: the SQLSTATE on `errno`, where Bun's SQL sets it, but only if it is a string of five digits and capitals; else "". Use it to ask whether an error is a given state.
  - `faultCode(e)`: `errno`, else `code`, else "no code", as text. Use it for log lines, and at the few sites that always read `code` too.
  - `faultMessage(e)`: the message, or else what was thrown.
  - `readFailedLine(what, e)`: the log line `<what> (<code>): <message cut at 200>`.
  - `missingFunction(e, name)`: whether the error is a 42883, raised for the named function itself. The name must appear as a whole word followed by its `(`, matched as written.
- **The SQLSTATE sites.** Each site still reads the fields it read before:
  - those that read `errno` alone call `sqlState`: agents.ts (its private copy is gone), brain-info.ts (`sqlstateOf` is gone), core/agenda.ts, core/mend.ts, core/weights.ts, core/writes.ts (two), parts-on.ts, preflight.ts (three), slots.ts, store-sql.ts (eleven: three became `missingFunction` calls, and a fourth keeps its read but its missing-function check is now a call as well) and store.ts;
  - those that read `errno` then `code` call `faultCode`: core/reads.ts (its exported copy, which core/neighbours.ts and core/plan.ts imported, is gone), core/writes.ts, consolidate-decide.ts (two) and store-sql.ts's stated-status label;
  - eight log lines that built "read failed (code): message" by hand now call `readFailedLine`: core/claims.ts, core/relations.ts, core/threads.ts, core/reads.ts (three), core/neighbours.ts and core/plan.ts;
  - five checks of the form "42883 and the message names the function" now call `missingFunction`, for these functions: agenda, ob1_weigh_recapture, ob1_work_claim_waiting, ob1_work_claim_closed_head and subject_repo_setting;
  - core/settled.ts's guarded reads now come from the module, unchanged.
- **The plain-object check.** 30 inline copies now call `isRecord`. 19 were written `=== "object"`, and 11 were negated and now call `!isRecord`. They are in:
  - brain-info.ts (seven), store.ts (eight) and consolidate-decide.ts (two);
  - core/filter.ts, core/model.ts, core/plugins.ts, core/writes.ts, metadata.ts and priority-infer.ts;
  - deliverables.ts and validity.ts, where each `obj` is now `isRecord(v) ? v : undefined`;
  - mcp-edge.ts, rest/app.ts, and mcp-server's app.ts (two) and exchange.ts.
- **Check 25's transport lists** now let mcp-edge.ts and the REST files import `isRecord` from `is-record.ts`, a leaf that holds none of the core's logic.
- **The dashboard's image stage** copies `sqlstate.ts`, which brain-info.ts now imports (test-server [36h] holds the list of files it copies).
- **test-thoughts [19]** holds the module, in six rows. **test-server** gains one row: a forget_thought fault that carries only the driver's code reports FAILED with no `errno`.

**What a user sees.** Nothing, for an error Bun's SQL throws: its `errno` is always a state, as a string. The changes are at these edges, and Bun's SQL throws none of them:

- a thrown `null` or `undefined`, a getter on `errno` that throws, or a revoked proxy used to make an inline read throw inside its own catch. The module's reads that replaced those inline reads now answer no state. A line beside them that reads the message by hand, such as capture's in core/writes.ts, still throws on a thrown `null`, as on main;
- a numeric `errno`, or an array, whose text spells a state (42883, `["42883"]`):
  - at the `errno`-only sites that made it text, it used to read as that state. Now it reads as none, as it already did at the sites that asked for a string;
  - at consolidate-decide's part-write fault and re-pool test, the reverse: main took no state from a non-string, but `faultCode` now makes it text;
- an `errno` that is not a state is now left out of two places: the parts read's failure key, which kept any value (`p0001`, -61), and forget_thought's `notForgotten[].errno`, which kept any non-empty string;
- slots.ts's session-ended test took any string `errno` starting `08` or `57P0` (`08`, `08006x`); it now takes only a state;
- `missingFunction` reads the name as a whole word, as agenda's check did: `x_ob1_weigh_recapture(` no longer reads as `ob1_weigh_recapture(`;
- an `errno` of "" beside a `code` logs "()" in four lines (two of reads.ts's, neighbours.ts's and plan.ts's), which said "(no code)" before. The other four of the eight already logged it that way.

**Held.**

- **The ticket's Verify:**
  - `git grep -n '\.errno' -- 'server-portable/*.ts' 'mcp-server/*.ts' ':!*test-*'` finds `sqlstate.ts` and one other line: render.ts's `m.errno`. As the ticket notes, that is a field of forget_thought's reply, not a SQLSTATE read.
  - The object guard, written either way (`=== "object"` or `!== "object"`, beside `Array.isArray`), is now only in `is-record.ts`, apart from `argumentsById` (see Not taken).
  - test-store-sql 380, test-rest-sql 733, test-agents 117 and test-thoughts 1,096 pass. So do the other suites that reach the changed code: test-e2e-sql 797, test-plugins-sql 146, test-server 2,164, test-rest 872, test-plugins 308, mcp-server's test-mcp 436, db's test-engines 809 and test-preflight 1,225, with a throwaway Postgres for the suites that need one.
  - Mutant: `sqlState` returns "". Then test-store-sql fails 16 rows (the `ob1_weigh_recapture` fallback's among them), test-rest-sql 28, test-agents 18, test-e2e-sql 14 and then stops, test-server 20 and then stops in [35], and test-thoughts stops in [14]. The ticket names two other fallbacks. test-server holds agenda's (below). No suite reaches subject_repo_setting's; SMD-5231 tracks that.
  - brain-info.ts imports leaves only: is-record.ts, priority-kinds.ts and sqlstate.ts.
- **Differential:** main's inline reads and the helpers were run on 200,000 random error-shaped inputs and compared against 13 states. They differ only on inputs Bun's SQL never throws, each listed above.
- **More mutants,** each caught:
  - `faultCode` reading `errno` alone (test-thoughts: the part-write fault's and the re-pool's `code` rows, and [19]);
  - `missingFunction` answering true for any 42883 (test-store-sql's "a missing function inside the weighing throws", and [19]);
  - `missingFunction` never answering true (test-store-sql 4, test-rest-sql 1, test-e2e-sql 1, test-server 2: agenda's `ORDER_UNAVAILABLE` and `waitingUnreadWhy`'s before_158, and [19]);
  - `sqlState` reading any `errno` as text, as main's agents.ts copy did ([19]);
  - each mutant in the table below, by the rows its Fix cell names.
- **Typecheck and the checker:** `.github/ci/typecheck.sh server-portable mcp-server db evals`, `bunx tsc --noEmit` in scripts/, and `bun scripts/check-consistency.ts`.

**Not taken.**

- **`server-portable/spans.ts`'s `faultOf`** keeps its own reads. It fills a span's code field, which takes any value shaped like a code, and its own test rows hold each edge.
- **`mcp-server/app.ts`'s `argumentsById`** keeps `typeof args !== "object" || Array.isArray(args)`, which lets a `null` through. Its comment says the SDK refuses a null before any handler runs, so `isRecord` there would change what the map holds only for a call that never arrives.
- **The db scripts' own readers:** `db/connect.ts`'s `errorReason` (SMD-4749), and the private `sqlState` copies in db/threads.ts and db/subject-sweep.ts, which read a string `errno`, else a string `code`. The ticket is about the server, and joining these is not part of it.
- **The part-write fault and the re-pool test keep no `typeof` check** of their own: an `errno` Bun's SQL sets is a string, so `faultCode` answers as main did for every server error. A socket's numeric `errno` is negative on POSIX, so none reads as a `22` state or 23503.
- **`missingFunction` matches an unquoted name** in lower case, as every caller's is; a quoted identifier (`"Agenda"(`) is not read.

**Tidied while the files were open.** Two tidy readers, each in its own copy. One took the comments the change wrote or made stale, 9 items in 7 files; each file says the same code as before. It found one comment wrong about the code, capture's 42501 note in core/writes.ts (the boyscout row). The other took this record, 36 items that keep every number, code span, quoted span and table row.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Nine plain-object checks written negated were missed | cold-read | the nine call `!isRecord`, 60704cc6e |
| 1 | Three mutants survived [19]: the `(` after the name dropped, the state's shape unanchored or in any case, `\|\|` for `??` in `faultCode` | mutant | [19] rows for a longer name, codes of the wrong shape, and an `errno` of "", 60704cc6e |
| 1 | `missingFunction` built a pattern from the name and threw on one that is no identifier, inside the catch it runs in | cold-read | the name is matched as written, 60704cc6e |
| 2 | Four mutants survived: in [19], the whole-word test cut to `_`, the name at the message's start, the 42883 read through `faultCode`; in every suite, forget's `errno` read through `faultCode` | mutant | [19] rows for each; a test-server row for a forget fault with the driver's code alone, 60704cc6e |
| 2 | `missingFunction` with an empty name matched any `(` after a non-word character | cold-read | an empty name answers false, 60704cc6e |
| 3 | Three mutants survived [19]: a digit or a capital before the name not read as part of a word, `\|\|` for `??` in `faultMessage` | mutant | [19] rows for `2agenda(`, `Xagenda(` and an empty message, 60704cc6e |
| boyscout | capture's 42501 comment said the check reads the state as agents.ts does, where it reads it through `faultCode` (`errno`, else `code`) | cold-read | the comment says `faultCode` |
