# 772. The release dry run adds the version stamp after the highest migration, and changes in place only this cut's own stamp that main does not have (SMD-5342)

**What changed.**
- **`scripts/assemble-release.ts` `versionMigrationAdvice`**, a new pure function, writes the dry run's advice on the version stamp. It reads the highest migration's number, the highest a release froze, the version that migration writes, and whether its file is on the project's main:
  - it writes the version already: no advice;
  - it is unfrozen, writes another version and is not on main: it is this cut's own stamp, so fetch main first (if main has it, add the next one instead), then change its value, its comment and db/README.md's sentence naming what each stamp writes, and add no file;
  - it is unfrozen, writes another version and is on main: add the next number, since a brain that runs main may have applied it and `migrate.ts` refuses an applied file that changed;
  - it is unfrozen, writes another version and git cannot say: add the next number, and the advice says what to change instead if it is this cut's stamp, not yet on main;
  - it is frozen, or writes no version: add the next number.

  The cut's plan calls it with `highestReleasedMigration(releases)` and `onMain`. `onMain` finds the remote whose URL is db/version.mjs's REPO_URL (`isRepoUrl`, https or ssh, with or without `.git`), not `origin`, which may be a fork or upstream, and asks git whether that remote's main, as last fetched, has the file; with no such remote, or no main fetched from it, git cannot say. Before, the plan numbered the file `hi + (writes === null ? 1 : 0)`, so a highest migration that wrote any version, frozen or not, was named again as the file to add.
- **The advice's wording.** It no longer tells the stamp's comment to name `FORK_VERSION` and `check-fork-consistency`, which `db/version.mjs` and the checker dropped at SMD-3765. It now names what v2.3.0's version commit moved: db/README.md's migration count, its map and its sentence naming what each stamp writes, where it said "db/README.md's map and the suites' migration counts" (no suite counts migrations now; check-consistency holds the count and the map); db/version.mjs's "(NNN today)"; and, on the BRAIN_VERSION line, its doc comment's release list and the two lines of its self-check that name the version. It says to run `bun scripts/gen-version.ts` (check 17e). The new file takes "the last stamp's shape" where it said 044's, whose comment names the old names, and "this cut's range then ends on it" where it said "the range below", which the dry run prints above. The file's header and MAINTAINING.md's step 1 say the same.
- **Twelve self-check rows:**
  - a frozen stamp (168 writing 2.3.0, a 2.4.0 cut) is followed by 169, and README's count, map and stamp sentence and the stamp's number in version.mjs's "(NNN today)" move;
  - a frozen stamp is followed whatever git says;
  - a highest migration writing no version is followed by the next one, frozen or not (two rows), and the advice does not give its number as version.mjs's stamp;
  - a stamp not on main, writing 2.3.1, is changed to 2.4.0 after a fetch, with no file added and no count moved;
  - a stamp on main is followed;
  - where git cannot say, a stamp is followed, with what to change instead;
  - a stamp writing the version gets no advice;
  - the advice names `gen-version.ts`, and neither the names before SMD-3765 nor the suites;
  - the project's remote is known by its URL in five spellings, and another repository's, a local path or a longer name is not (two rows).

**Why.** The rule has been in the script since 2026-09-22. A cut whose highest migration was still the previous cut's stamp was told to write over a frozen file: before v2.2.0 the dry run said to add 146, v2.1.0's stamp, and after v2.3.0 it said to add 168.

**Held.** In a scratch clone, the dry run on seven states set by hand (`origin` at the project's URL unless the row says otherwise):

| State | The dry run says |
| --- | --- |
| main at `33672e9aa`, whose highest is 168, frozen | add 169 (it said add 168 before) |
| main at `3732ca41b`, whose highest, 169, writes no version | add 170 |
| a cut branch whose 170 writes 2.3.1, not on origin/main | change 170's value |
| the same, origin/main pointed at it | add 171, 170 being on main |
| the same, origin/main removed | add 171, git cannot say |
| the same, `origin` upstream's URL, its main holding 170, no remote at the project's URL | add 171, git cannot say |
| as above, and a remote `project` at the project's URL whose main lacks 170 | change 170's value |

Each mutant fails a self-check row or changes one of the seven states:

| Mutant | Self-check rows failed | States changed |
| --- | --- | --- |
| The old numbering | 4 | 4 |
| The frozen test dropped | 1 | 0 |
| The git test dropped | 2 | 3 |
| Git unable to say read as not on main | 1 | 2 |
| The change and add cases swapped | 2 | 2 |
| `>=` for `>` at the frozen bound | 1 | 0 |
| No early return for the right version | 1 | 0 |
| The gen-version step dropped | 1 | 0 |
| The `FORK_VERSION` clause put back | 1 | 0 |
| "writes no schema_version" reworded | 2 | 0 |
| The change case told to move the count | 2 | 0 |
| The change case's fetch dropped | 1 | 0 |
| The add case without README's stamp sentence | 1 | 0 |
| The add case without version.mjs's "(NNN today)" | 2 | 0 |
| The add case giving the highest migration as "(NNN today)" | 2 | 0 |
| The note dropped where git cannot say | 1 | 0 |
| `isRepoUrl` keeping `.git` | 1 | 3 |
| `isRepoUrl` not reading ssh | 1 | 0 |
| The plan passing no frozen bound | 0 | 1 |
| The plan never asking git | 0 | 3 |
| `onMain` taking `origin` whatever its URL | 0 | 2 |
| `onMain` never reading main's tree | 0 | 1 |
| `onMain` reading no main as absent | 0 | 1 |

**Held by no row.** The plan's call and `onMain`, which the self-check does not run: only the scratch clone's states hold them, and CI runs no such clone.

**Not done.** A stamp main has, edited on the cut's branch to the cut's version, gets no advice, and `--write` takes it, though a brain that applied main's copy then reports drift. The check that would see it compares the file with main's; it was there before this change, and is not this ticket's. SMD-5347 asks for a Brain Checks step that refuses any PR editing a migration main has, a cut's among them.

**Tidied while the files were open.** After three review passes: `onMain`'s docblock says it reads the main of the remote at REPO_URL, where it said origin/main; the comments and this record call the thing "the version stamp" throughout; MAINTAINING.md's step 1 says the older stamps name `FORK_VERSION` (121, 146, 147 and 168 name `BRAIN_VERSION`), and that the dry run reads `main` as last fetched.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The change case told the maintainer to move db/README.md's map and the suites' migration counts, which a value changed in place leaves right | cold-read | its own words: the comment, db/README.md's sentence on each stamp's value, gen-version.ts; a row refuses a count there |
| 1 | Any unfrozen highest migration writing another version was sent to be changed, though a brain may have applied it and migrate.ts refuses an applied file that changed | cold-read | the change case needed a version no release has (pass 2 replaced this) |
| 1 | The plan passed `lo - 1` for the frozen bound, so an off-by-one there was held by nothing | cold-read | it passes `highestReleasedMigration(releases)` by name |
| 1 | No row held the words "writes no schema_version", or a frozen highest migration writing no version | cold-read | a row for the frozen one; both none-written rows assert the words |
| 1 | After the fix above, no row held the frozen test or its bound: each frozen row's file wrote the last release's version, which sent it on too | mutant | a row for a frozen stamp (pass 2: one git calls not on main) |
| 2 | Pass 1's change case rested on check 17d holding every schema_version on main to BRAIN_VERSION; it holds only the highest writer, and nothing holds BRAIN_VERSION to the last release on main, so a stamp merged to main ahead of its cut's `--write`, or any stamp before a first release, was sent to be changed after a brain applied it | cold-read | decided by git: the change case needs the file absent from origin/main; where git cannot say, the stamp is added, with a note |
| 2 | "A version no release has" was tested against the last release alone | cold-read | gone with pass 1's case |
| 2 | The add case left out db/README.md's sentence naming what each stamp writes, and named suites' migration counts that no suite keeps | cold-read | README's count, map and stamp sentence; the header and MAINTAINING.md's step 1 too |
| 2 | The record's evidence was the dry run on main, which main's 169 changes once merged, and two mutants would then be held by nothing | cold-read | five states set by hand in a scratch clone, and each mutant run against them |
| 3 | `onMain` read `origin/main`, whatever `origin` was and however stale: an `origin` that is a fork or upstream, or a main not fetched since the stamp merged, sent an applied stamp to be changed | cold-read | the remote whose URL is REPO_URL (`isRepoUrl`, two rows), none being "git cannot say"; the change case says to fetch main first; two states for it |
| 3 | The advice and MAINTAINING.md left out db/version.mjs's doc comment, its release list and "(NNN today)", which every version commit moves | cold-read | the BRAIN_VERSION line and the add case name them, as the header and MAINTAINING.md's step 1 do |
| 4 | Pass 3's add case gave the highest migration's number as version.mjs's "(NNN today)", which names the highest stamp: on main with 169, which writes no version, it said "(169 today)" where the comment says 168 | run-it | it gives only the new number; a row refuses the highest migration's there |
