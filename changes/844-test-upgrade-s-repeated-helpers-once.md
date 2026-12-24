# 844. test-upgrade's repeated helpers, once — 197 copies in its sections are 27 declarations, and three suites share one one-hot builder (SMD-4305)

PR 1 of SMD-4305's two, as the plan on the ticket cuts them: the helpers and the one-hot builder (the ticket's steps 1 to 3, this PR), then the section opener (step 4), if this one reads well.

**What changed.**
- **The helpers, once.** Every body that three or more section-local helpers shared is now one module-level declaration above section [1], 27 in all, with 197 copies gone:
  - the one-hot `vec` (43 copies) and its two-axis form, now `vec2` (3);
  - `auditCount` (27), `aclOf` (8), `bodyOf` (7), `matchThoughtsForms` (4), `idsOfKind` (4), `agendaBody` (3) and `agendaArities` (3);
  - `agentOf` (8: five named `agentOf`, three `agent`), `plainThought` (3: two `thought`, one `note`) and `closeReasonOf` (3: two `reasonOf`, one `reason`);
  - `thoughtWithFingerprint` (8), `fingerprintOfContent` (7) and `storedFingerprintOf` (5);
  - the JSON snapshots of rows: `thoughtRowsWithCreated` (12), `thoughtRowsWithSupersedes` (8), `thoughtRows` (7), `facetRows` (5), `thoughtRowsWithModel` (4), `fingerprintRows` (4), `derivationStamps` (4), `derivationInputs` (4) and `thoughtRowsWithEmbedding` (3);
  - `assertionsHash` (3), `settledPart` (4) and `lockWaitOf` (3).
- **How.** A helper that read the section's connection takes it as its first argument: `audits()` is `auditCount(sql)`. Two helpers also read a value of their section, which is now an argument too: `settledPart(sql, KEY, …)` the pass key, and `lockWaitOf(sql, thirdPid, …)` the session it watches. `rows` or `stamps` meant different columns in different sections, so each snapshot's name says what sets it apart, and its doc lists its columns.
- **A script made the cut, after parsing the file with TypeScript.**
  - It grouped the copies by their text, the name included, white space folded. Copies of one name with different bodies stay apart, as the ticket asks. Groups of one body under several names were given one name.
  - It took a copy only if the copy read nothing of its section but `sql`, the section's one-hot `vec` and a value named to pass as an argument.
  - It checked that at every call the connection (and that value) resolve to the same declaration as in the copy, and that no name it gave is already in scope there.
  - It ran three times. `settledPart`'s copies read their section's `fp`, so the second run took them once the first had made `fp` the module's `fingerprintOfContent`; the third took the two triples review pass 2 found.
  - It refused a copy with a comment above it. The one such copy, an `agent`, was let through by its line, and its comment, on the agent ids, was moved by hand above the constants that use them.
- **`oneHot(dim, axis)` in `db/test-support.ts`.** test-schema's `unit`, test-live's `unit` and test-upgrade's `vec` call it.
  - It gives the old text for every whole axis below the width: compared at widths 8, 768 and 1024, axis by axis.
  - It throws for any other axis. Before, test-schema's and test-live's builders made text pgvector refused for an axis at or past the width (one entry too many at the width, empty entries past it), and the zero vector for a negative or fractional axis.
  - No call of `unit` in the two suites was found to pass an axis outside the width. The literal axes go up to 224 (220 written in a call of `unit`, 224 through test-live's `seed`), against widths of 768 and 1024. The other arguments were traced to their sources (counts such as `8 + live.length` and `40 + i`, and [17]'s loop over the width).
  - test-upgrade's `vec` keeps the zero vector past the width, as its builder always gave it: [20bf], on migration 114, calls `vec(i)` for i up to 9 at width 8.
  - The ticket named it `unitVector`. `seededRandom` already answers a `unitVector`, a random one, so this one is `oneHot`.

**Why.** On main at 605899f11, test-upgrade's 133 sections held 641 helper constants (`const name = (…) => …`). By body, 251 of them were identical copies, in 54 groups. A fix to one copy did not reach the others, and a reader could not tell a section's `rows` from another section's of the same name without comparing their text.

**Held.**
- **No label changed.** test-upgrade ran on Postgres (`db/with-postgres.sh`) on main's code and after, each run printing 1,145 lines of section headers and rows. With uuids and full timestamps masked, the lines that differ each differ in a value the run printed:
  - the order of candidates read `ORDER BY` their random ids;
  - a lock key hashed from a random id;
  - a printed length of the agenda's text, in a row that compares that text before and after within the run;
  - and clock times, among them a label whose printed JSON is cut at a fixed length after a time.
- **The calls reach the shared helper.** `auditCount` changed to answer a new number at each call fails 42 rows in 27 sections, the sections the copies of `audits` were in. Changed to answer 0, it fails none: every row compares the count before and after.
- **Checks.** The db typecheck, check-unused, check-copies, the consistency checker, and db's test-cli and test-connect pass. check-copies reads no test file, so its record does not move.

**Measured after.**
- test-upgrade: 1,012 of 1,012, as on main's code.
- test-schema: 4,285 of 4,285 at the default width and 4,285 of 4,285 at 768, as on main.
- test-live's `long` shard: 396 of 396. Its [17] builds a one-hot vector on every axis of the width.
- test-upgrade went from 9,787 lines and 940,471 bytes to 9,661 and 924,692.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 2 | `oneHot` gave the zero vector past the width, where test-schema's and test-live's `unit` built a vector pgvector refused: a slip there would no longer fail | cold-read | `oneHot` throws outside the width; test-upgrade's `vec` keeps its zero vector |
| 2 | Grouped by name and body, two triples of one body under different names stayed in their sections | cold-read | `plainThought` and `closeReasonOf` |

**Not taken.**
- **Pairs.** 27 bodies held by two copies each (54 copies) stay in their sections. Hoisting a pair, with its doc line, makes the file no shorter, and puts the text away from both uses.
- **One-hot values.** Twelve `const vec` or `const VEC` strings are values, not helpers, and stay: five written as `[1, ...new Array(OPTS.dim - 1).fill(0)]` and seven with `Array.from`.
- **The section opener.** 184 `dropSchema(URL_)` calls and 130 `const sql = new SQL({ url: URL_, max: 1 })` lines open the sections. The ticket's step 4, a wrapper for them, is the second PR.
- **`vec2` near the width.** At the last axis, `vec2` drops its 0.5, with no word. Refusing there would change what a section can build, so it stays as it was.
