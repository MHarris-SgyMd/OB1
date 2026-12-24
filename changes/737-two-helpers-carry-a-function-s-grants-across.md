# 737. Two helpers carry a function's grants across a change of its signature — `ob1_capture_function_acl` and `ob1_replay_function_acl`, with `ob1_function_forms` saying which migration made each form, migration 166, in place of the ladder and replay 18 migrations pasted (SMD-4742)

**What changed.**

- **`db/migrations/166_function_acl_helpers.sql`** adds a table and two functions. The functions are SECURITY INVOKER, with EXECUTE revoked from PUBLIC; the table is granted to no role.
  - `ob1_function_forms`: one row for each form the replay ran on, with the function name, the argument types, the migration and when it was recorded. Each type is spelt by schema and internal name (`pg_catalog.int4, public.vector`), so the spelling does not move with the search path. Only the replay writes the table, and only the capture reads it.
  - `ob1_capture_function_acl(migration, name, signatures)` takes the calling file's number, a plain lower-case function name, and argument types: the new form's first, then each earlier form's, newest first. It returns a capture, `{"migration", "form", "acl"}` as text. The acl is '' when the new form stands or no function of that name stands. Otherwise it is the `proacl` of the first earlier form that stands, '' for the default grants. Where a function of that name stands in no listed form, the capture reads `ob1_function_forms`. If a form that stands was made by a migration numbered after the caller's, the caller is being applied again on its own under a later change of the signature, by hand as preflight's remedies say or by a suite's per-file re-apply. The later file drops the form this one makes, so the acl is '', as the hand-written ladder gave. Otherwise the capture raises (22023) and names the forms that stand. A full `--reapply` runs the file that made the first form again before the caller, so the caller's capture finds a listed form. A qualified, quoted or upper-case name is refused: it would resolve for `to_regprocedure` and match no `pg_proc.proname`, so the raise could never fire.
  - `ob1_replay_function_acl(target regprocedure, capture)` refuses a missing or malformed capture, and a target other than the form the capture's list put first. It records the target in `ob1_function_forms` under the capture's migration. With an acl other than '' it then does what 148's DO block does: it revokes every grant the target holds, PUBLIC's included, and grants each EXECUTE item back to its grantee, `WITH GRANT OPTION` where the item held one.
- **`scripts/check-consistency.ts`** gains check 64. It holds each migration numbered after 166, outside its `--` comments and any redefinition of a helper, to five rules. A statement that names a helper (DROP [IF EXISTS], COMMENT ON, GRANT, REVOKE … FUNCTION) is no call. Its probes pin what it reports and what it passes, 166's own text among them as a later file's redefinition, and read from 147 on it must find both 148's ladder and its replay. The rules:
  - it names no `aclitem`, however spelt: a hand-written replay casts the captured text to it;
  - it sets an `ob1.acl_` setting only from a value that calls the capture, which rules out the ladder;
  - it passes the capture its own number in digits, the number the replay records;
  - it replays a capture only as read back from a setting that a capture earlier in the file set. A capture another file left in the session is not replayed, nor one written into the replay's call, which runs after the CREATE;
  - it captures a function before it drops or creates it, since after either the capture carries nothing. The rule reads by name, not by overload, so DDL of another form of the name before the capture is reported too: a file captures at its top.
- **`db/README.md`**: the count (166), the map entry, a paragraph for 166, and in §4 the rule, the four lines a migration writes in their order, and what the helpers do not cover. Three of its sentences, and two comments in **`db/config.mjs`**, named the core functions held from PUBLIC: they now name 163's two too, or no longer say there is only one.
- **`db/test-schema.ts`**: a new section [151] holds the helpers and the table. Two censuses now name 166's objects as the migrator's: [40]'s census of functions held from PUBLIC, which said every such function was in a grant group, and the census of tables the migrations' grant groups name, which said every table was.
- **`db/test-support.ts`**: both functions in `FUNCTIONS` and the table in `TABLES`, so a reset drops them.
- **`server-portable/version.ts`**: `LATEST_MIGRATION` 166.

**The version contract.** A table and two functions added, nothing else touched: MINOR under MAINTAINING.md.

**Departures from the ticket.**

- The capture takes a third argument, the calling file's number, ahead of the two the ticket names, and returns the new form and the migration beside the ACL. The ticket does not say what the capture does when no listed form matches. Raising there closes the silent loss the ticket describes, but a re-apply meets the same state when a later file has changed the signature again. At review pass 2, the maintainer chose to tell the two apart by a table recording which migration made each form, over reading the ledger or a flag set by `migrate.ts`. The replay checks its target against the capture's new form, so a list copied from an earlier file fails rather than leaving the new form PUBLIC's.
- The ticket asks that the helpers be grouped "like the other ob1_ helpers, so they fit config.mjs ROLE_GRANTS". Only the migrator, which owns all three objects, uses them, so no group grants them and there is no `ROLE_GRANTS` row; the two censuses name them instead.
- Check 64 reports the ladder too, and any `aclitem`, not only `aclexplode(v_acl`. The ladder is where the grants were lost, and the replay can be spelt several ways.
- The 18 files that paste the ladder stay as written: they are hashed. The forms they made have no `ob1_function_forms` row, so a later list that misses one raises.

**Not held.**

- Overloads of one name: the capture decides by name, not by lineage. Where a form of the name that stands was made by a later migration, the capture carries nothing for a list that misses a form that stands, even when the later form is another overload's. One file applied again by hand after a later file retired the form it made, while another overload of the name stands, raises. `upsert_thought` stands in three forms.
- A form made by a later migration through no helper has no row: a file applied again on its own under such a change raises, as the ladder would not have.
- A change of the return type alone keeps the arguments: the capture finds the "new" form standing and carries nothing, so the DROP and CREATE lose the grants. README §4 says to avoid one, as 094 and 114 did.
- Check 64 misses a ladder or replay written with neither mark: a setting name built by `format()` or spelt `E'…'`, a capture kept in a plpgsql variable or a temporary table, a CASE one arm of which calls the capture, and what follows a helper's redefinition whose body is in single quotes. It misses a mark after two dashes inside a string on its line, and it reads no plugin's migrations. The order rule cannot place a capture whose function is named by anything but a literal, or DDL that names the function quoted, in another schema than public, among several in one DROP, with no argument list, or built by `format()`. It reports, though no rule is broken, a mark inside a string or a block comment (a helper's signature passed to `to_regprocedure`, say), a call by named argument, and DDL of another overload of the name before the capture.

**Not here.** SMD-4853, the related ticket: `migrate.ts --reapply` leaves `ob1_forget_thought_body` with other grants than a first apply does. That function's signature does not change, so these helpers do not reach it.

**Held.** Each mutant below was run against test-schema [151], sliced from the suite onto a fresh PGlite with 166 applied, or against the checker, or against test-upgrade. Every one fails a row.

| Id | Mutant | Fails |
| --- | --- | --- |
| A1 | the replay drops `WITH GRANT OPTION` | four rows |
| A2 | the capture's raise dropped | the list missing the form that stands |
| A3 | the capture does not read the new form standing | the section throws at the re-capture |
| A4 | the replay does not revoke PUBLIC's grant | the round trip; the new form standing |
| A5 | the replay does not revoke a role's grant the target holds | the replay onto a form holding other roles' grants |
| A6 | the replay skips PUBLIC's captured grant | the default grants and PUBLIC's |
| A7 | the default grants captured as NULL, not '' | the section throws |
| A8, A9 | the file leaves the capture, or the replay, PUBLIC's | the shape; the re-apply |
| A10 | an earlier form's grants never captured | seven rows |
| A11, A19, A20, A21 | the capture's refusal of an empty list, no number, a NULL name, a NULL list dropped | the refusals row |
| A12 | the replay's refusal of a NULL target dropped | the refusals row |
| A13 | a function of the name in a schema off the path read as standing | the section throws at the off-path capture |
| A14 | an acl of '' replayed as a grant list | the section throws |
| A15 | a form a later migration made ignored | the section throws in the chain, at the capture under a later form |
| A16 | a form the caller's own migration made read as a later one | the list missing the form that stands |
| A17 | a form with no row read as made later | the list missing the form that stands |
| A18 | a name that is not a plain identifier let through | the refusals row |
| A22, A23 | the replay records no row, or records the form under another migration | the round trip; the section throws in the chain, at the capture under a later form |
| A24 | a form made again keeps its first migration | the form made again by 700 |
| A25 | the replay does not check its target against the capture's form | the copied list |
| A26 | a missing capture replayed as nothing | the refusals row |
| A27 | a capture short of a field let through | the refusals row |
| A28 | the table's CHECK on the migration dropped | the shape |
| A29 | the table granted to PUBLIC | the shape |
| B10 | the replay grants nothing back to the owner | the round trip |
| R1, R3 | the grantee unquoted in the GRANT, or in the role's REVOKE | the section throws at the quoted role |
| R2 | the earlier forms read oldest first | the two earlier forms standing |
| X2 | only the first earlier form read | the section throws at the form listed third |
| X7 | a later row of any form of the name counts, standing or not | the list missing the form that stands |
| X8 | the argument types spelt by `oidvectortypes`, which follows the search path | three rows; the section throws at the type off the path |
| N5 | an earlier listed form read before the new form standing | the chain applied again; the form made again by 700 |
| N11 | a capture without a numeric migration let through | the refusals row |
| C1 | check 64 reads comments | its probes |
| C2 | check 64 reads the helpers' own file | its probes |
| C4 | the ladder rule takes any value | its probes; 148's ladder not found |
| C5 | the number rule takes any number | its probes |
| C6 | the replay rule reads one spelling of the cast only | its probes for the setting and CAST spellings |
| C7 | a helper's redefinition read as code | its probes for 166's text as a later file |
| C8 | a statement naming the capture read as a call | its probes |
| C9 | the orphan rule never reports | its probes |
| C10 | `DROP FUNCTION IF EXISTS` read as a call | its probes |
| C11, C12 | the order rule never reports, or a replay reading no setting passes | its probes |
| K1 | the ladder rule reads to the end of the file | its probes |
| O2, O3, O4 | rule 5 reads only `DROP FUNCTION IF EXISTS`, matches a name as a prefix, or reads only CREATE OR REPLACE | its probes |
| U1 | test-support's `FUNCTIONS` without the two helpers | test-upgrade [21]: both survive the reset |
| U2 | test-support's `TABLES` without the table | test-upgrade [21]: the table survives the reset |

C3, check 64 dropping its report of the tree's files, passes on this tree, which holds no such file. With a migration 167 added that breaks three of its rules (the ladder, the number and the replay), the checker reports it at lines 2, 3 and 6, and C3 reports nothing.

**Checks run.** test-schema 4,008 of 4,008; test-upgrade 948 of 948 (with-postgres.sh); `scripts/check-consistency.ts` PASS; `bunx tsc --noEmit` in `db/` and `scripts/`; test-connect and test-cli PASS.

**Tidied while the files were open.** Two tidy readers, each in its own copy. One took the comments the change wrote, 24 items in the migration's header, test-schema [151] and check 64; each file says the same code as before. It found five comments wrong about the code: the table said to hold only the forms the replay carried grants to, the 148 self-check said "were neither found" where either missing fails, a [151] comment named a row where the number is the call's, rule 4's comment read as if a literal ran after the CREATE, and the capture read "the first earlier form" where it is the first listed one that stands. The other took this record and the README's paragraphs, 10 items that keep every number, code span and table row, and fixed five sentences: "four sentences" that are three, "any form" where the capture reads forms that stand, the table's rows, "the first earlier form", and a blind-spot list that left out two of the check's. The boyscout row is the COMMENT the readers could not touch.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | After a second change of a signature through the helpers, the first file applied again on its own raised: its capture met the later form, named in no list (the finding said `--reapply`; pass 3 showed a full `--reapply` runs the file that made the first form again first) | run-it | the capture takes the caller's number and returns '' where the ledger records a later file; test-schema [151] re-applies a two-step chain in order, 05f08c246 |
| 1 | Check 64 reported any `aclexplode(`, so a new table copying 160's grant mirror would fail it | run-it | it reports only `aclexplode` over text cast to `aclitem[]`; probes hold 160's and 144's shapes passing, 05f08c246 |
| 1 | Check 64 passed a hand-written ladder beside the helper's replay, and the ladder is where grants were lost | run-it | it reports an `ob1.acl_` setting set from anything but the capture, 05f08c246 |
| 1 | The capture returned '' with no raise for a schema-qualified, quoted or upper-case name, since `proname` never matched | run-it | it refuses a name that is not a plain lower-case identifier, 05f08c246 |
| 1 | No row held the grantee's quoting in the replay: two mutants dropping `quote_ident` passed | mutant | the round trip and the replay onto held grants include a role whose name needs quoting, 05f08c246 |
| 1 | No row held that the newest earlier form is read first | mutant | a row with two earlier forms standing, 05f08c246 |
| 1 | The README's recipe wrote `<new args>` in the capture's array, which takes types, and in CREATE, which takes names | cold-read | the array and the regprocedure say `<new arg types>`, 05f08c246 |
| 1 | A row said a replay leaves only what was captured, which holds for grants the owner made | cold-read | the row says so, 05f08c246 |
| 2 | Pass 1's fix read the ledger: a file applied again on its own over no ledger or an empty one still raised on a second change of a signature, and a newer tree's ledger row turned the raise off on a first apply | run-it | the maintainer chose a table: the replay records which migration made each form, and the capture carries nothing only where a form that stands was made by a later migration; the ledger is not read, 05f08c246 |
| 2 | Check 64 reported a later file that redefines either helper, its CREATE, COMMENT and REVOKE read as calls and the replay's body as a hand-written replay | run-it | a helper's redefinition is not read, and a statement naming the capture is no call; probes hold 166's own text as a later file, 05f08c246 |
| 2 | A list copied from an earlier file, its new form not put first, carried nothing and left the new form PUBLIC's | run-it | the capture returns the form its list put first, and the replay refuses another target, 05f08c246 |
| 2 | Check 64's replay rule missed other spellings (the setting cast directly, CAST, a double cast), and its ladder rule reported a capture wrapped in COALESCE | run-it | it reports any `aclitem`, and the ladder rule takes a value that calls the capture anywhere, 05f08c246 |
| 2 | No row held the owner's own grant after a replay, or the capture's refusal of a NULL name or list | mutant | the round trip reads the owner's entry, and the refusals row covers both, 05f08c246 |
| 2 | The README's §4 rule left the no-ledger case out | cold-read | the rule no longer reads the ledger, 05f08c246 |
| 3 | Check 64 read `DROP FUNCTION IF EXISTS ob1_capture_function_acl(…)` as a call whose number was not the file's | run-it | a statement naming a helper after `IF EXISTS` is no call; a probe holds it, 05f08c246 |
| 3 | One file applied again by hand after a later file retired its overload, another overload of the name standing, raised where the ladder carried nothing | run-it | named under Not held and in README §4: the capture decides by name, 05f08c246 |
| 3 | The record, the README and [151]'s chain row said the later-row branch serves `--reapply`, which runs the file that made the first form again first and never reaches it | run-it | each says a file applied again on its own, by hand or by a suite's per-file re-apply, 05f08c246 |
| 3 | A blank line split this table after pass 1 | cold-read | the line is gone, 05f08c246 |
| 3 | README and `config.mjs` still said three core functions, or one, are held from PUBLIC | cold-read | they name 166's two, 05f08c246 |
| 3 | No row read an earlier form listed third, or held that a later row must belong to a form that stands (two mutants passed) | mutant | a row reads a form listed third, and a later row for a form no longer standing does not stop the raise, 05f08c246 |
| 3 | The recorded argument types followed the search path (`oidvectortypes`), so a capture under another path missed the row | run-it | each type is recorded by schema and internal name; a row moves a type off the path, 05f08c246 |
| 3 | A replay with no capture of its own in the file read a setting another file's capture left in the session, and recorded the form under that file's number | run-it | check 64's fourth rule: a replay reads a setting a capture earlier in the file set, 05f08c246 |
| 3 | Nothing said a change of the return type alone loses the grants | run-it | README §4 and Not held say so, 05f08c246 |
| 4 | A capture placed after the DROP, after the CREATE, or written into the replay's call carried nothing and left the new form PUBLIC's, and check 64 passed all three | run-it | check 64's fifth rule: a capture comes before the file drops or creates the function; its fourth reports a replay that reads no setting back; README §4 says the order, 05f08c246 |
| 4 | The header and a row gave "a fresh brain" as when no function of the name stands, which an apply in order never meets | cold-read | each names a file applied again after a later one dropped the function, 05f08c246 |
| 4 | No row held that the new form standing wins over an earlier listed form beside it (a mutant passed) | mutant | the chain's forms are held from PUBLIC, so an earlier form re-made beside the new one holds other grants, 05f08c246 |
| 4 | Check 64's ladder rule passed its probes while reading to the end of the file (a mutant) | mutant | a probe sets a ladder for one setting and then a capture into another, 05f08c246 |
| 4 | The replay's refusals did not hold a capture missing its migration (a mutant) | mutant | the refusals row reads one, 05f08c246 |
| 4 | The record said `upsert_thought` has two overloads | cold-read | three forms, 05f08c246 |
| 5 | The Held table gave A4 three rows, where pass 4's chain change left two, and the C3 note said the test file breaks all three rules, of five | run-it | the table and the note say what the runs show, 05f08c246 |
| 5 | Rule 5's probes did not pin its pattern: requiring `IF EXISTS`, matching a name as a prefix, or reading only CREATE OR REPLACE passed them (three mutants), and its skip of a statement naming a helper was never reached | mutant | probes for a plain DROP, a plain CREATE and names holding the captured one; the skip is gone, its pattern needing a quoted second argument no such statement has, 05f08c246 |
| 5 | Nothing said rule 5 reads by name, so DDL of another overload before the capture is reported | run-it | the check's comment, README §4 and this record say so, and to capture at the top of the file, 05f08c246 |
| 5 | The check's header and this record listed different blind spots, and neither named rule 5's | cold-read | both list the same, rule 5's among them, 05f08c246 |
| boyscout | The table's COMMENT, the changelog, the README and check 64's comment said `ob1_function_forms` records the forms the replay carried grants to, where it records every form the replay is called on | cold-read | each says the form the replay is called on |

Not taken from pass 1: moving the README's recipe out of §4, "A schema with no ledger". The guard rule for a new migration stands there already.
