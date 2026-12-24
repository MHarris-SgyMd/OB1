# 851. test-upgrade's section opener — one call where 168 places spelled out a reset up to a migration (SMD-4305)

PR 2 of SMD-4305's two: the section opener, the ticket's step 4. PR 1 (OB1 PR 1176) declared the sections' repeated helpers once.

**What changed.**
- **Two helpers above section [1].**
  - `schemaBefore(stop)` is test-support's `resetSchema(URL_, { ...OPTS, only: (f) => f < stop })`: drop the schema, then apply every migration whose file sorts before `stop`.
  - `brainBefore(stop)` runs `schemaBefore(stop)` and answers `new SQL({ url: URL_, max: 1 })`. The section still closes that connection itself, where it did.
  - Both reach the database by `URL_`, not by a connection: the exception to the block's rule that a helper which queries takes the section's connection. The block's heading says so, and which opener a section uses: `brainBefore` when it connects at once, `schemaBefore` when it connects later or not at all, `resetSchema(URL_, OPTS)` when it needs every migration.
- **The uses.** Of main's 184 `dropSchema(URL_)` calls, 164 were followed at once by an apply up to a migration. Four more places ran the same another way: [11]'s `build` through `resetSchema(URL_, { …, only: (f) => f < "021" })`, [20y] with its cut found between the drop and the apply, [20ao] through `before094`, a filter it used only there, and [20bz] through a loop over two such filters, which now carries their cuts, as other sections' loops do. Where the section's `sql` was opened next, 108 places, the opener is now `const sql = await brainBefore(stop)` (in [20x], whose `sql` is a `let`, `sql = await brainBefore(the073)`); the other 60 are `await schemaBefore(stop)`. A cut is a string literal in 59, a migration file found by name (`the085`) in 91, and a loop variable or parameter in 18.
- **One way to reset.** Three `dropSchema(URL_)` calls followed at once by an apply of every migration are `resetSchema(URL_, OPTS)`, as three other sections already wrote it.
- **Left as they were.** 14 of main's 184 `dropSchema(URL_)` calls: the rest are the 164, [20y]'s, [20ao]'s and [20bz]'s, and the three full resets. Each of the 14 is followed by something else: a connection (5), an apply under another filter (1), a run of the migrator (3), or other setup (5). The connections a section opens under other names (`probe`, `admin`, `sql2`, …) stay too; three sections' `sql`, opened after one of them, now come from `brainBefore` ([20z], [20ab] and [20be]).
- **A script made the change, after parsing the file with TypeScript.** It took only a run of statements with nothing between them but white space and line comments. One run had a comment between the drop and the apply, on the state the section starts from; it sits above the call now. [11]'s, [20x]'s, [20y]'s, [20ao]'s and [20bz]'s openers and the three full resets were changed by hand.

**Why.** After PR 1, the opener was still written out in full, two or three statements in each of 168 places. A section's cut is now the one argument a reader looks for.

**Held.**
- **The rewrite is exact,** checked at this commit by a script kept outside the repository, so CI does not repeat it. The two helpers' code is held to the text above, word for word. Then, with every `resetSchema` call written as the drop and the apply it runs, on both sides, and each new call written back as the statements it stands for, the file is main's again, but for two comments this PR rewrote (the file's header and the helper block's heading) and four places, each read: the comment that moved, [20y]'s cut found before the drop rather than after it, [20ao]'s `before094` written in place, and [20bz]'s loop carrying cuts rather than filters. The comparison exits with an error on any difference but those: a copy with one call's cut changed fails it, and so does one with `f <= stop` in `schemaBefore`. What CI repeats is the next point: every row of the suite, run on the rewritten file.
- **No label changed.** test-upgrade ran on Postgres, on main's file and after. With uuids and full timestamps masked, the lines that differ each differ in a value the run printed.
- **Checks.** The db typecheck, check-unused, check-copies and the consistency checker pass.

**Measured after.**
- test-upgrade: 1,012 of 1,012, as on main's file.
- test-upgrade went from 9,661 lines and 924,692 bytes to 9,394 and 910,630.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | `schemaBefore` wrote out again the drop and apply of test-support's `resetSchema` | cold-read | `schemaBefore` calls `resetSchema` |
| 1 | The script, looking for `dropSchema`, missed [11]'s opener spelled through `resetSchema` | cold-read | `brainBefore("021")`; three full resets are `resetSchema(URL_, OPTS)` |
| 2 | Three openers of the helpers' shape stayed spelled out: [20x]'s reopened `let sql`, [20y]'s with its cut found between the drop and the apply, [20ao]'s through a one-use filter | cold-read | `brainBefore` in each, by hand |
| 3 | [20bz]'s loop over two filters `(f) => f < X` stayed spelled out | cold-read | the loop carries the cuts, and calls `schemaBefore` |

**Not taken.**
- **The ticket's shape.** The ticket proposed `atMigration(stop, body)`, a wrapper around a section's body. That fits only the sections that open once and close once at their end, re-indents each of them, and its `finally` would close a connection after a failed section where today nothing does. The maintainer chose helpers that answer the connection instead, so the close stays the section's, in place.
- **[20ai], [20an] and [20at].** Each opens its `sql` right after the drop, then finds its cut and applies up to it. Moving the connection after the apply is exact only if Bun's client connects at its first query, not when it is made, which was not measured; so each stays as it was.
- **PR 1174 (SMD-5001 PR 1, migration 176)**, open as this is written, adds section [20dg] with the three lines spelled out. Either can merge first: the three lines still run beside the helpers. In either order [20dg] stays spelled out until someone converts it, which replaces its three lines with the one call the block's heading names.
