# 695. test-schema drops its last-definer pins, and its restore checks read the restored body rather than the files re-applied, keeping every term that reads the database (SMD-5022)

**What changed.** `lastDefinerOf(fn)` reads the migration files, not the database. So an assertion on its answer failed only when a new migration redefined the function, and then it failed whatever the new body did. SMD-4984 counted 102 such terms on main at f36da460, written with `startsWith` and `endsWith`. Read with the TypeScript parser on main at b64bd302a, there were 139, the same pin also written as `=== file` (30), as a regex's `.test` (4), as a list's `.map` (2) and once through a variable. On the maintainer's word every form goes, because two `=== file` pins on `update_thought` were among the rows that SMD-4984's stand-in still failed once the other pins were taken out.
- **Pin terms go, the other terms stay.** 69 assertions lose their pin terms and keep the rest: overload counts, sentinels and comments read from `pg_proc`, and behaviour. A script cut each pin term, with the `&&` beside it, at the spans the parser gave, so no kept term was retyped. Five more pins sat in a helper, a variable or an object key, and were taken out by hand ([87], [99], [121], [137], [143]).
- **Assertions that held only pins go.** 19 assertions held nothing but pins, three of them in loops. One more held only a restore's file list: [20]'s, pinned on purpose so that a successor would see the clauses move. The behaviour row above it reads those clauses from the database.
  - That is 24 assertions a width: 3,948 where main at b64bd302a has 3,972.
  - Three of the removed assertions said in their messages that a migration did not redefine something: 031 the claim functions, 050 the writers, and 061 the delete and the projector. Each is a comment now, because a check on what a frozen file defines could not fail.
- **Restore checks read the body, not the file list.** Five checks named the files that `restoreShipped` re-applied ([8b], [8e], [20], [51], [67]). Five more named them through `includes`, `some`, `join` or `JSON.stringify`. [20]'s went whole (above). Each of the other nine now reads what the restore puts back, or relies on the term beside it that already did. Among them:
  - [8b] checks that the 4-argument `match_thoughts`, which 014 puts back beside the shipped one, is gone again.
  - [51] reads the one `update_thought` of the shipped signature, and 080's capture.
  - [92] reads the relation sentinel in the door.
  - [134] reads the shipped body of `thought_validity`, and [143] the shipped body of the claim stamp's writer. Each body is read before the re-apply.
- **preflight is asked to name the last definer.** [31] compared what the reader, `ownedFunctionsIn`, answered for three functions to three file names. With that pin, a new definer of one of them forced someone to look at its remedy in `server-portable/preflight.ts`.
  - **What it holds.** On the maintainer's word [31] now holds eighteen functions. Sixteen are those whose last definer a remedy states in so many words ("NNN last defines …"), the refusal trigger aside. The other two are `trace_provenance` and `release_thought`, kept from the first three, whose remedies apply their last definer's file.
  - **What it checks.** For each function, the reader must agree with `lastDefinerOf`, and preflight's source must name, whole, the file that `lastDefinerOf` reads.
  - **What that catches.** A new definer that preflight names nowhere fails the check. One that preflight names anywhere passes, even if an older remedy still names the file before it. `THEN_055` is such a remedy on main: it says 060 for `upsert_thought` and `update_thought`, which 080 and 148 last define, and [31] passes because preflight names those files elsewhere. SMD-5098, filed for the refusal trigger's remedy (below), lists this too.
  - **What it does not hold.** Remedies that only apply a file, such as `APPLY_079` and `APPLY_110`, are not held. SMD-5096 is filed for a check that ties each remedy to its function, which would cover both the stale remedy and these.
  - **The refusal trigger.** It is left out: `THEN_055` names 055 for it, where 139 is its last definer, and 139 is named nowhere in preflight. SMD-5098 is filed to fix that remedy and add the function to [31].
- **Messages say what is checked.** Each message, section header or "The shape" comment that stated a migration as the last definer now prints `lastDefinerOf`'s answer, or drops the claim. Comments that tell a section's history (which file carries which body, and why a restore is needed) still name last definers, since a comment cannot fail. `lastDefinerOf`, `restoreShipped`, `definedIn` and `CARRIES` stay, because the restores need them.

**Held.** Every run below was taken on the suite as committed at 85715c3f0, the boyscout commit, in scratch trees at main b64bd302a.
- **Both widths pass.** Each runs 3,948 assertions, on PGlite.
- **No pin is left.** No assertion compares `lastDefinerOf`'s answer, or a restore's file list, to a file name. [31] compares that answer to the reader's answer and to preflight's source. Outside messages and the restore helper, three other calls read the last definer's file or apply it.
- **A correct redefinition needs no edit to the suite; a wrong one still fails.** SMD-4984's stand-in is `162_smd5022_standin.sql`, holding 148's whole text, in a scratch tree.
  - While preflight's remedies still name 148 for `update_thought`, the stand-in fails [31] alone.
  - Once the remedies name the stand-in, as a real new definer's change would make them, the suite passes with no edit (3,950, the per-file rows counting the stand-in).
  - With preflight naming it, the stand-in broken three ways fails rows that read the installed function: without the review lock 6, without the fingerprint lock 5, without the metadata derivation 6.
- **Other last definers, re-run unchanged, leave no pin.**
  - The same stand-in holding 079's or 110's whole text passes the suite with no edit; neither file defines anything on [31]'s list.
  - Holding 074's, 080's or 152's text, it fails [31] alone, as it should: preflight's remedies still name those files for `match_thoughts`, `upsert_thought` and `claim_work`.
  - 120's text is no correct redefinition. Re-running it puts back bodies and comments that 130 and 134 replaced, and the rows that read them fail.
- **Each rewritten restore check fails without its restore.**
  - A stub in place of each guarded `restoreShipped` call fails its row. That holds for all nine checks that were rewritten, [51]'s among them ([20]'s went whole).
  - A [134] whose re-apply does nothing fails its row, and so does a [143] whose re-apply does nothing.
  - An [8b] that finds 014's 4-argument form already gone before the restore fails its row.
  - [51]'s read of 080's capture is false just before the restore, and true after.
  - A preflight whose remedies name 073 for `upsert_thought`, or name 151 nowhere, fails [31].

**Tidied while the files were open.** Comments that the cuts left long or ran together are re-wrapped to their sections' widths or split back into paragraphs, and three conditions the cut joined are re-broken where main broke them. Three comments that no longer matched their checks are brought up to date ([51], [58], [146]); [51]'s, main's own, named the wrong files for its restore. This record's long bullets are split. No code or message moved.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | [8b]'s rewritten restore check read the 7-argument body, which 014 never touches: 014 adds its 4-argument form beside it, so the check passed with the restore skipped | cold-read | the forms counted, two before the restore and one after |
| 1 | [143]'s restore check repeated a call 158's body answers the same as the shipped one; with the restore skipped the suite passed | cold-read | the writer's body read before the re-apply, compared after the restore |
| 1 | [51]'s comment promised the one `update_thought` the restore leaves, and nothing checked it once the file list went | cold-read | one `update_thought`, of the shipped signature |
| 1 | [31]'s pin was what made preflight's remedies move with a new definer; without it a stale remedy went unseen | cold-read | preflight's source must name the file `lastDefinerOf` reads |
| 1 | Eight messages, seven section headers and twenty "The shape" comments still named a last definer nothing checks | cold-read | reworded |
| 1 | [89]'s restore message still named 148 as the shipped file, seen in the stand-in run's output | run-it | reworded |
| 1 | [140]'s `file153` left unread | cold-read | removed |
| 1 | [133]'s `file` left unread, found by `tsc --noUnusedLocals` against main's own unused names | automated | the re-apply kept, the name dropped |
| 1 | The record said every restore check read the restored body, and that no term compared `lastDefinerOf`'s answer | cold-read | corrected |
| 2 | [31]'s preflight check passed once preflight named the new file anywhere, as a new definer's own check would, and failed a remedy written with the bare file name | cold-read | the bare name accepted; the record says what the check catches; SMD-5096 filed for one that ties each remedy to its function |
| 2 | Seven comments still listed a last definer among what their section checks ([32], [43], [126], [134], [136], [140], and [143]'s, orphaned when its variable went); [99]'s counted four functions where 111 has three | cold-read | reworded, the orphan deleted |
| 2 | Three messages still named a definer as fact: [32]'s and [33]'s re-applies (033, 060) and [67]'s "074 applied" | cold-read | the numbers dropped; [67]'s reads `lastDefinerOf` |
| 2 | [82]'s "082's rule unchanged" and [84]'s "the listing untouched by 094" were backed only by the pins | cold-read | dropped |
| 2 | [134]'s restore check did not ask that the re-apply changed the body, so it would pass with nothing to restore | cold-read | the re-applied body must differ from the shipped one |
| 2 | Two messages read awkwardly after the edits ([35], [135]) | cold-read | reworded |
| 2 | The record's "69 assertions" left out five pins taken out by hand | cold-read | the five named |
| 3 | [31] held three functions where preflight states the last definer of nineteen; reading them found one remedy already stale on main (the refusal trigger's, naming 055 where 139 is its last definer) | cold-read | widened to eighteen, on the maintainer's word; the refusal trigger left out, filed as SMD-5098 |
| 3 | [51]'s restore check did not read 080's capture, which the restore puts back over 046's | cold-read | 080's sentinel read in the 3-argument form; a probe reads it false before the restore |
| 3 | The reviewer's second term for [51], 073's stamp, could not fail there: a probe read 073's body in place before the restore as after | run-it | not added |
| 3 | [79]'s and [144]'s messages still said what only the pins checked | cold-read | trimmed |
| 3 | [76]'s literal of `config.mjs`'s remedy names 074 as `match_thoughts`' last definer | cold-read | named under Not changed; SMD-5096 covers it |
| 4 | [31]'s comment, the record and the Changelog called its list every function preflight states a last definer for; it is the sixteen stated in so many words plus two kept, and plain apply-a-file remedies are not held | cold-read | the list described as it is |
| 4 | `THEN_055` is stale for `upsert_thought` and `update_thought` too (it says 060, where 080 and 148 last define them), which [31] cannot see and SMD-5098 did not list | cold-read | said in [31]'s comment and the record; added to SMD-5098 |
| 4 | Nothing prompts adding the refusal trigger to [31] once its remedy is fixed | cold-read | SMD-5098's Work adds it |
| 4 | The record's restore bullet left out [51]'s new read of 080's capture | walkthrough | added |
| tidy | The record's runs named no commit, and had been taken on four versions of the suite across the passes | cold-read | every run retaken on 85715c3f0, and the Held section says so |
| tidy | The subject said the restore checks were dropped where nine of ten were rewritten; the restore bullet counted [20]'s, which went whole; two counts named no commit | cold-read | corrected |
| tidy | The body did not say SMD-5098 lists `THEN_055`'s stale writers, and "three other calls" had no scope | cold-read | said |

**Not changed.**
- [31]'s `ownedColumnCommentsIn` row pins which file last comments three `thoughts` columns. That pin is on a column comment, not on a function's last definer, so it stays.
- [76]'s rows compare `db/config.mjs`'s `--reapply` remedy word for word, and that remedy says "074, the last definer of match_thoughts". A new definer of `match_thoughts` makes it false, and fixing it means editing those rows. That is a remedy's text, not `lastDefinerOf`'s answer, and SMD-5096 covers it.
