# 681. Check 61 fails a migration after 161 that names the retired --baseline, and db/README.md keeps the prerequisite guard with a hint naming --reapply alone (SMD-4737)

**What changed.** SMD-3325 retired `migrate.ts --baseline` and wrote into `db/README.md`, when 112 was the last migration, that a new migration does not paste the prerequisite guard: the `DO` block that refuses, naming what the file needs, where the ledger records a file whose objects the schema lacks. 46 of the 49 migrations after 112 pasted the guard anyway (121, 146 and 147 need nothing earlier), and `db/test-upgrade.ts` holds the refusal for each guarded one from 110 on, so the guard is wanted. What was wrong is its hint, pasted from file to file: "adopted with --baseline?" names a flag the migrator refuses. 98 files from 030 to 161 carry it. Nothing held the README's rule.

The maintainer chose, of three ways, to keep the guard and fix its words (2026-12-09). Not chosen: a shared helper migration the guards call (a migration and a version bump for one string), or no guard, which drops a refusal the suites hold.

- **`scripts/check-consistency.ts`, check 61:** a migration numbered after 161 names `--baseline` nowhere, a comment included. No new file has a reason to name it. The check reads the tree through its own reader one number lower and finds the hint in 161, or says its reading is broken. Eight probes hold what it reports: the old hint after 161, on line 2 and on line 201 (a guard's hint sits deep: 161's is on line 90), and in 200; the new hint; the word baseline in its plain sense; the flag in a comment alone; the flag on two lines, the first reported; and the old hint in 161. Two files that name the flag are each reported.
- **`db/README.md` §4:** a new migration that needs an earlier one's objects carries the guard, and its hint names `--reapply` alone, given in full. The count is 98 files from 030 to 161, where it said 52 to 111. Check 61 is named.

**Checks.** `bun scripts/check-consistency.ts` passes on this tree, and `scripts/`'s `tsc --noEmit`.

**Held.**

- **The ticket's Verify, the plant otherwise complete:** on a copy of the branch, 161 copied as `162_planted.sql`, entered in the README's map and count, and `server-portable/version.ts` regenerated, so no other check has cause to fail. With 161's hint the checker fails on one violation, `162_planted.sql:90`; with ` (adopted with --baseline?)` cut from it, it passes, exit 0.
- **A bare plant,** a `162_*.sql` with the old hint on line 2, is reported by check 61 at `162_…sql:2`; with the hint naming `--reapply` alone, check 61 draws no line.
- **Mutants:** 13, each killed, run on the clean tree and with the plant: the cutoff taken as `<` (161 is then reported), the cutoff skipping every file, the self-check's lower cutoff ignored, the one file after the cutoff read alone, the first line read alone, the first 50 lines read alone, the last line reported, the match broadened to the plain word, the line number off by one, the tree's loop dropped, the loop stopped at the first file reported, comment lines skipped, and the tree read as empty (the self-check fires).

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Every probe put the flag on line 1 or 2, so a reader of a file's first 50 lines passed every probe, and every real migration after 161, whose guard's hint sits far down | mutant | a probe with the hint on line 201, ec1240430 |
| 1 | No probe held that the plain word passes, so a match broadened to `baseline` passed every probe and would fail a migration that says "a baseline count" | mutant | a probe of the plain word, which passes, ec1240430 |
| 1 | The self-check looked for the flag in 161 with its own `includes`, beside the reader, so a reader that read nothing from the tree still passed on a clean tree | mutant | the self-check reads 161 through the reader, one number lower, ec1240430 |
| 2 | Every probe and the plant used 162, so a reader of the one file after the cutoff passed them all, and a 163 with the old hint would pass | mutant | a probe in 200, ec1240430 |
| 2 | Every probe held one file, so a loop that stopped at the first file it reported passed them all | mutant | a probe of two files, each reported, ec1240430 |
| 2 | Every probe named the flag once, so a reader that reported the last line naming it, not the first, passed them all | mutant | a probe of the flag on two lines, the first reported, ec1240430 |

**Not taken.**

- **Open migrations that carry the old hint:** the SMD-4446 PR 3 stack, OB1 PRs 895, 898 and 900, adds three migrations whose guards ask "adopted with --baseline?". Main has since taken 161, so the stack renumbers before it merges, and check 61 then fails it until those unreleased files drop the phrase. Were the stack to merge first, `BASELINE_LAST` would move to its last number instead.
- **The files through 161** keep their hint: each is hashed in the ledger, and an edit fails every brain that applied it.
- **2.0.0's changelog line,** which puts the hint in 030 to 111, is a released note and stays; this record's Changelog line says where the hint is now.
- **A rule that a guard's hint name `--reapply`:** the guard is pasted whole, hint and all, and the hint text given in the README is the one to paste. A check of each guard's shape would read plpgsql the checker does not parse.
