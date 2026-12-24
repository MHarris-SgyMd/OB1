# 806. test-schema's first part — sections [1] to [43] on a database of their own, the shared helpers in a module, PR 1 (SMD-4732)

PR 1 of SMD-4732's six, as the plan on the ticket cuts them: the support module and sections [1] to [43] (this PR), then one PR a range, [44]–[59], [60]–[94], [95]–[122], [123]–[142], and [143] on, the open tail, last.

**What changed.**
- **support.ts.** The helpers the sections share, moved out of the file's preamble.
  - `HERE` (db/, as before), `MIGRATIONS`, `subst`, `unit`, `blend`, `files`, `definedIn`, `lastDefinerText` and `FINGERPRINT_RULE`: main's, now exported. `CARRIES` and `Restored` stay the module's own: `restoreShipped` reads the first and answers the second, and nothing outside the module names either.
  - `brainHelpers(db)` binds the helpers that work on a database to one part's: `q`, `one`, `src`, `refused`, `captureAs`, `reapply`, `fpOf`, `functionsNamed`, `restoreShipped`, `applyLastDefiner`, `withoutWalkIndex`, and `shippedWalkIndex()`, which reads the index definition `withoutWalkIndex` keeps, now per database; [8e]'s two reads call it.
  - `lastDefinerOf` answers a `LastDefiner`, which prints the file's name in a message and is no string, as `restoreShipped`'s `Restored` is no array: the db typecheck refuses `lastDefinerOf(fn) === file`, a `.startsWith` on it, its file read by name and its use where a string is typed, under whatever name it is bound as. A conversion to a string first (`String(…)`, a template, `+ ""`, `.toString()`, `.toJSON()`, `JSON.stringify`), a loose type or a cast, and two answers compared are not refused; each says what it does. `_refusals`, never called, holds the refusals in the typecheck itself: were either type made string-like or array-like, its `@ts-expect-error` lines would go unused and fail it. The helpers read the file's name through the module's own `lastDefinerFile`.
  - A part opens with `const db = await partBrain(import.meta.url)`, which marks it opened, prints its file's name, and gives it a `freshBrain()` (every migration applied once, as [1] leaves one; a file that fails to apply is a failed row, as in [1]) or, for part 1, which passes `{ migrated: false }`, an empty database its [1] migrates. It ends with `await partEnds(db, import.meta)`, which marks it ended, closes the database and, run alone, reports it as the variant `part N, width W`. The entry ends with `suiteEnds(variant)`, which fails a row for each part that did not open and each that opened and did not end, then reports. Nothing else reports: `assert` is the one tally, and a part has no `report()` to end the run early.
- **part-1.ts.** Sections [1] to [43] as they were written, but for these: [8e]'s two reads call `shippedWalkIndex()`; [8e]'s message prints `String(lastDefinerOf(…)).slice(0, 3)`; [31]'s remedy row, which compares two readers of the files with each other and with preflight's text, converts with `String(…)` in its comparison and its message, with a comment saying why; [39] joins from `HERE` where it joined from `import.meta.dir`. Above them, the imports its sections use, one directory deeper, and `partBrain`; below them, `partEnds`.
- **The entry.** db/test-schema.ts keeps its header and the sections from [44] on. It loads part 1 with `await import(…)` on a line of its own, below the imports, so part 1 runs to its end before the next line; prints its own name, takes a `freshBrain()` for its sections, and ends with `suiteEnds(\`width ${EMBEDDING_DIM}\`)`, the report as before. CI and db/ci-parity.sh run it unchanged. Its header says where a new migration's section goes (its end, as before) and how to cut the next part, step by step.
- **The checker.**
  - **Check 65** holds `restoreShipped`'s and `lastDefinerOf`'s signatures, read as code, and `_refusals` whole. Main's check 65 read the suite's text for a `lastDefinerOf` used as code; the type holds that now, in every part, save the conversions above.
  - **Check 34**'s prose says a suite's parts run through its entry, which fails a row for any part that did not run to its end.
  - **Checks 41 and 42** read a file in a `test-*` directory as a suite's (41 a `bench-*` directory's too): 41 passes over part 1's `SELECT *` rows, and 42 holds its listeners to loopback.
  - **Checks 47 and 54** have their entries for the names part 1 now holds: docs/01-getting-started.md and db/README.md are named by part 1, and 9 of the suite's 94 "Open Brain" lines moved with it.
- db/tsconfig.json includes `test-schema/*.ts`, so the db typecheck reads every part. The root .dockerignore keeps db/test-schema/ out of the build contexts. db/README.md and MAINTAINING.md say how to run a part alone. docs/vendored-disposition.md and evals/README.md cite their sections by number in part-1.ts; db/config.mjs and db/migrate.ts name support.ts as the caller that substitutes migrations. 73 places outside the suite cite `db/test-schema.ts [N]` for a section now in part 1, 67 of them in migrations a release freezes: they name the suite, still the file CI runs, and stay.
- A script did the cut from main's file, keeping the imports each file uses.

**Why.** The file is 2.9 MB and 28,513 lines, and every migration's pull request appends to its tail. Cut into parts, each on its own database, a part is a file of under 0.5 MB whose sections read no other part's state, and the parts can run side by side later.
- Every section is a `{ … }` block, or, for [1] and [2], a loop that binds nothing outside it, so no binding passes from one section to a later one; what a section leaves for later ones is in the database.
- Every section runs on the fully migrated schema [1] builds, so a part's database applies every migration, not the files "up to its range" as the ticket had it.
- Six candidate parts, each run alone on such a database, all passed; their counts, less [1]'s 171 rows in each of the five that ran [1] to build theirs, sum to main's 4,151.
- A database costs about 1.4 s to build and a snapshot 0.17 s to load; six parts add about 7 s to a run of about 380 s, so each builds its own.
- **Why the type lands here.** Check 65 read main's one file for a `lastDefinerOf` used as code; the parts needed it read in each. Review passes 1 to 3 found ways past each reading of the parts' text, and past check 34's reading of the entry's imports; at the third the maintainer chose to replace both, with the type and with the run's own rows.

**Held.**
- **The cut.** One run with two migrations broken, each read by one range alone (043's list of open tool names, read by [42] in part 1; 170's refusal of an INVALID index, read by [154] in the entry), failed those two rows and nothing else.
- **The types.** `lastDefinerOf(…) === file`, an alias imported as `ld` and compared the same way, and a `.startsWith` each fail the db typecheck; so do `type LastDefiner = string`, a public field, and `Restored`'s field read by name, at `_refusals`' unused `@ts-expect-error`. `lastDefinerOf` answering a string, or a line of `_refusals` dropped, fails check 65.
- **Every part runs.** A part not imported, a stray `part2.ts`, a part never opened, and a slow part imported with no `await` that outlasts its entry each fail the run with a row naming it. Part 1 alone records `part 1, width 1024` and exits 1 on a broken 043. Each file was restored byte for byte after.
- **Not held:** a part that exits the process of itself, before the entry's `suiteEnds`.
- The checker, the db and scripts typechecks, and check-unused pass.

**Measured after.**
- **Counts.** test-schema 4,151 of 4,151 at both widths, as main's (ac68987bb); part 1 alone 1,470 of 1,470. Merged with main at ebffce73e, whose sections from [44] on run in the entry: 4,197 of 4,197 at both widths, as main's own run there.
- **Labels.** Against main's output, no label changes; lines differ in values a run prints (ids, times, random draws), the order of tied rows, and the two lines that name the file whose sections follow.
- **Only the moves.** Part 1's sections differ from main's in the lines What changed lists for part-1.ts; the entry's from [44] on in one, [67]'s message printing `String(lastDefinerOf(…)).slice(0, 3)`.
- **Time.** Main's and this branch's suites at both widths, the four side by side: 383 s and 377 s at the default width, 373 s and 369 s at 768.

**Review passes.** Five, and a tidy read. A row a later pass replaced says so.

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Check 65 read a file from its first section header, so a pin between a part's imports and its first section, or below the entry's `freshBrain()`, passed | mutant | each file read below its imports (replaced in pass 3) |
| 1 | A part not named `part-N.ts`, or a section in support.ts, was read by check 65 for no pin | mutant | db/test-schema/ held to support.ts and the parts (replaced in pass 3) |
| 1 | Check 65 took `restoreShipped`'s signature from any line of support.ts, a copy in a block comment among them | mutant | the signature read as code |
| 1 | Check 65's cross-file probe tested the reader's `used` set, not the loop over the files that passes it | mutant | one function reads the files (replaced in pass 3) |
| 1 | A part the entry does not import runs in no CI step, and no check saw it | cold-read | check 34 held the entry's imports (replaced in pass 3) |
| 1 | Check 42 read only `test-*` and `smoke*` files, so a listener in a part went unchecked | cold-read | check 42 reads a `test-*` directory's files |
| 1 | The parts entered the build contexts, about 0.5 MB | cold-read | .dockerignore keeps db/test-schema/ out |
| 1 | A migration that failed to apply made `freshBrain()` throw, with no tally, where [1] fails a row and goes on; a part run alone has no [1] | cold-read | a failed row, and the run goes on |
| 2 | An import that renamed `lastDefinerOf` hid every use of the alias from check 65 | run-it | such an import reported (replaced in pass 3) |
| 2 | Check 34 counted a part's import line in a comment, a template, a block, a function never called, or after `report()` | run-it | the line counted only as top-level code (replaced in pass 3) |
| 2 | An import written with no `;` ran on through the next line of check 65's prelude | run-it | an import ends at its specifier (replaced in pass 3) |
| 2 | A part imported below the entry's `freshBrain()` would run with two databases open, and check 34 let it | cold-read | the imports held above `freshBrain()` (replaced in pass 3; the header asks for it) |
| 2 | A Finder `.DS_Store` beside the parts failed check 65's directory rule | cold-read | dotfiles pass (replaced in pass 3) |
| 2 | A part with no header failed as the checker's own fault; `CARRIES` and `Restored` were exported for no reader | cold-read | the part named (replaced in pass 3); the two kept the module's own |
| 2 | The signature read as code, and check 34's numeric order of the parts, had no probe | mutant | a probe each (the order's replaced in pass 3) |
| 3 | A part copied from part 1's head and tail could keep its empty database (its sections then threw, with no tally) or drop the report (run alone, a failing row exited 0) | walkthrough | one call at each end, `partBrain` and `partEnds` |
| 3 | [8e] and [67] printed `lastDefinerOf(…).slice(0, 3)`, and [31] compared the answer with two readers' strings: the type refused all three | automated | `String(…)` in each, [31]'s with a comment |
| 3 | Both readers had more ways past: check 65 missed an alias imported with `as` on a line of its own or by its quoted name; check 34 counted imports under a brace-less `if`, after `process.exit` or `await report()`, and missed one with a trailing comment | run-it | both replaced, the maintainer's choice: `lastDefinerOf` answers a `LastDefiner`, and the entry fails a row for a part that did not run |
| 4 | Check 65 held the signatures, not the types: `type LastDefiner = string` kept the line and let every pin through | run-it | `_refusals`, whose `@ts-expect-error` lines fail the typecheck once a type turns string-like |
| 4 | `d["file"]` read the private field, which TypeScript allows by bracket | run-it | `#file` and `#files` |
| 4 | A part imported with no `await` was marked as run while it ran on, and its rows were lost once the entry ended first | run-it | a part marked ended too; a row for one that opened and did not end (in `suiteEnds` since pass 5) |
| 4 | A part that called `report()` itself ended the run before the parts after it, with no row | run-it | a row at the report (replaced in pass 5) |
| 4 | A dotfile, a declaration file or a directory named `*.ts` beside the parts drew a not-run row | run-it | skipped |
| 5 | A part that called `report()` after `partEnds` still ended the run, with a passing tally and no row | run-it | `report()` no longer exported; the entry ends with `suiteEnds`, a part alone in `partEnds` |
| 5 | `Restored`'s field went back to TypeScript's `private`, or public, and the typecheck passed: `_refusals` held no line for it | run-it | a refusal of `r["files"]` |
| 5 | Check 65 held `_refusals`' signature alone: its body emptied, or a refusal dropped, passed | run-it | its body held as written |
| 5 | A failing log did not say which file a section is in | cold-read | `partBrain`, and the entry, print the file's name |
| tidy | Check 65 found `_refusals`' signature in the raw text, so a commented-out copy above an emptied real body passed | mutant | the signature found as code |

**Not taken.**
- **Sections [44] on** stay in db/test-schema.ts until their pull requests; a new migration's section still goes at its end.
- **What [44] on no longer inherit.** In main they ran on what [1] to [43] left: the enhanced-thoughts community schema [31] applies (8 columns on `thoughts`, 5 indexes, 4 functions), `thought_audit`'s 9,823 rows, TimeZone `UTC` (a fresh database's is `GMT`), and every file applied a second time by [2] and again by the sections' re-applies and restores. They pass with the schema applied and `UTC` set, 2,681 of 2,681, so nothing is hidden today. The schema beside the core was held by accident; SMD-5394 asks whether to hold it on purpose.
- **The parts run one after another**, as the sections did. Running them side by side is a later question.

**Tidied while the files were open.** After the five review passes, three tidy readers, a slice each, gave 30 items, all taken, none of them code (each changed `.ts` file transpiles as before): 9 in support.ts's and the entry's comments, 7 in the checker's, 14 in this record and the docs.

**Follow-ups.**
- SMD-5394: hold the core beside the enhanced-thoughts schema on purpose, or say it need not be.
- SMD-5416: migration 027's section prints `[28]`, as 029's does; renumber it.
