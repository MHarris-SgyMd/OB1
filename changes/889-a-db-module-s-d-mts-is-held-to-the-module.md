# 889. A db/ module's `.d.mts` is held to the module's exports by name, and version.d.mts stops claiming the typecheck does it (SMD-5303)

**What changed.**

- **Check 68 compares names.** It lists every `db/*.d.mts` that git tracks or would track and reads the export names of the `.mjs` beside it with Bun's parser (`Bun.Transpiler`'s scan). None of the module's code runs, in the checker's process or a child, so the checker loads no file by a path it builds. On all nine modules the parser's names are the names an import gives. The module's export names must equal the value names its `.d.mts` declares at top level, with nothing missing on either side. A value is an `export const`, `let`, `var`, `function` (an overload counts once) or `class`; an `export interface` or `type` is a type and is not compared. A top-level statement is any `export` outside every bracket, comments cut, wherever it starts on its line: indented, after an inline block comment, or second on a line. One inside a namespace's or class's braces is not. An `export` in any other form fails as one the check does not read, so it can't hide a name: an `export { … }` list, `export *`, `export default`, `export =`, an enum or namespace, or a `const` naming two bindings in one statement. So does an `export * from` in the module, whose names the parser does not list. A `.d.mts` with no module beside it fails, and so does a module that does not parse. Probes pin both readers. On the declaration side: one text in every form it reads, with an export inside a comment and one inside a namespace that it must skip; one with each top-level statement not at column 0; and one in every form it refuses. On the module side: one text whose names include a re-export and a default, plus an `export * from`.
- **`db/version.d.mts`'s header** said the file was "checked against the implementation by CI's typecheck so the two cannot drift". It now says what the other eight declaration files say: the typecheck reads the `.d.mts` alone, a missing name fails at load for a static import and at call for a dynamic one, and a declared type is never checked. It adds that check 68 holds the names.
- **`db/README.md`**, where it says a plain-JavaScript module needs a `.d.mts`, now says what check 68 holds and what it doesn't (the types).

**Why.** Nine db/ modules have hand-written declaration files: `config`, `extract-config`, `grants`, `pass-keys`, `pass-remedies`, `plan-config`, `plugin-logins`, `sql-rules` and `version`. The db and scripts typechecks set neither `allowJs` nor `checkJs`, so they read only the `.d.mts`. With an export renamed in `sql-rules.mjs`, the db typecheck still passed. A static import of the old name failed only when its module loaded, and a dynamic one, as test-server's is, only when the value was called. The names agreed in all nine pairs on this branch's base, but nothing would have failed had they stopped agreeing.

**Held.** `bun scripts/check-consistency.ts`, check 68, with its probes.

**Measured after.** Each mutant was run against the checker, with the files restored afterwards:

- One export renamed in each of the nine modules, all at once. Each rename was of a name that no module the checker loads imports statically. Check 68 reported 18 failures, two per module: the new name undeclared, and the old name declared but not exported.
- A declaration with nothing behind it, one failure for each name: at column 0 in `version.d.mts`, indented in `sql-rules.d.mts`, after an inline block comment in `pass-remedies.d.mts`, and two on one line in `plugin-logins.d.mts`. A `const` naming two bindings, added to `grants.d.mts`: one failure, as a form not read.
- An `export * from` added to `pass-remedies.mjs`: one failure, as a form not read.
- A rename of `highestReleasedMigration` in `version.mjs` stops the checker before check 68 runs: `release-artifacts.ts` imports that name statically, so the load fails. That is the loud case the ticket's notes describe.

On the tree as committed, check 68 passes, and the db and scripts typechecks pass.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Check 68 imported every db/ module that has a `.d.mts`, by a path it built, so three modules no check file imports ran inside the checker, outside the agent runner gate's list of files the checks load. | cold-read | The module's names are read by Bun's parser; none of its code runs |
| 1 | The declaration reader took only `export` at column 0, so an indented statement, one after an inline block comment, or a second on a line went unread, declared with nothing behind it and passing | cold-read | Any `export` outside every bracket is a statement; three probes for the three forms |

**Not taken.** `checkJs` over the nine modules, measured with `tsc --allowJs --checkJs` on the modules alone. Under `--strict`, as the db typecheck runs, it reports 181 errors: 130 are TS7006, a parameter with no JSDoc type. Without `--strict` it reports 2: a `{}` assigned to a `Record` in `config.mjs`, and a JSDoc parse error in `plan-config.mjs`. Either way it checks each module against its own JSDoc and never against its `.d.mts`, because TypeScript resolves an import to the `.d.mts` beside the module. So it would not catch a declared type drifting from the code. Holding the types too would need a JSDoc type on every export and a per-module check that the declaration and the JSDoc agree. That is more than this ticket's low priority asks for, so it is left out.
