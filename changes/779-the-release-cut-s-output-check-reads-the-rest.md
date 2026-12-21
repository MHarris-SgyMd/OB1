# 779. The release cut's output check reads the rest of CHANGELOG.md against the file before the cut (SMD-5341)

**What changed.**
- **`scripts/assemble-release.ts` `changelogRestProblems`**, a new pure function that `outputProblems` calls, reads CHANGELOG.md as lines, blank lines included, with no call to `insertChangelogSection`. The links are the run of `[label]: url` lines that ends the file, blank lines among them, with any space or none after the colon, as check 17a and `insertChangelogSection` take. A line of that shape anywhere else counts as body, and the blank lines before the first link are the body's: under a first cut's Unreleased heading they are its body, which the cut replaces with one. A file whose `[Unreleased]` link is not in that run is refused, not compared. The function checks four things:
  - The body after the cut, with its first `## [<core>] - ` section taken out, equals the body before the cut with every line under `## [Unreleased]` replaced by one blank line. That is how each of the 14 cuts from 1.0.0 to 2.3.0 left it. The section runs to the next `## [` heading, a line beginning `[Unreleased]:`, or the links. `outputProblems`' own read of the section stops at the first two as well, so a line past a stray `[Unreleased]:` line is read as body.
  - That section sits under `## [Unreleased]` and one blank line, and a blank line parts it from an older section or the links after it.
  - The links are the old ones, except that the `[Unreleased]` line compares from `v<core>` to HEAD on the base it had, and the `[<core>]` line follows it. That line holds the URL the plan computed, and the URL must compare from where the `[Unreleased]` link before the cut did, so a plan that read the wrong last release is refused too.
  - The newlines that end the file are as they were.

  A problem names the first line that differs, with its line number in the file the cut writes and the line it should be; where the lines end too soon, it gives the number of the last line there and names the line the cut should write next; where they run on, it counts the lines past the last the cut should write and names the first of them that is not blank. A file before the cut with no `## [Unreleased]` line, or no `[Unreleased]` link, is refused, not read as a match; so is one whose `[Unreleased]` link is not `<url>/compare/<from>...<to>`, the message naming that line.
- **`outputProblems`' read of the new section** now holds its heading line to `## [<core>] - <date>`, the date the plan computed, which no other check read; and it holds its blank lines to the ones the cut writes: one before each `###` heading and no other. It refuses a line of white space alone, two blank lines together, a blank line before anything but a heading, and a heading with no blank line before it. The read used to skip every blank line.
- **The compare URL and the date are the plan's.** `buildPlan` computes the new version's compare URL once, from the last release's tag (or the upstream pin, for the first), and passes it to both `insertChangelogSection` and `outputProblems`, the second with the cut's date as well. The check holds the link and the heading the cut wrote to what the plan computed, not to what the renderer made of them.
- **Twenty-six self-check rows:**
  - the ticket's five changes are each refused: a bullet dropped from an older section, an older section doubled (named by its heading), a line left under Unreleased, the new compare link on the wrong base, and the `[Unreleased]` link left at the old tag;
  - the new link is held to the plan's URL;
  - the fixture's three links are the ones the cut writes;
  - the links out of order are refused, and so is the new link missing;
  - a link line moved up into an older section is read as body, and its link as missing from the end;
  - a stray `[Unreleased]` line in the new section, and the lines after it, are refused;
  - a line of white space, or a second blank line, in the new section is refused;
  - a blank line missing before a `###` heading, or one before a bullet, in the new section is refused;
  - the new section running into an older one with no blank line is refused;
  - a plan's compare URL from the wrong release is refused, though the cut wrote what the plan computed;
  - an `[Unreleased]` link the cut cannot read is refused, the message naming it;
  - a link block with a blank line among its links, and a link with no space after its colon, is read as links;
  - the new section is refused below an older section, and refused written twice;
  - a blank line added after the links is refused, its newlines counted;
  - a file before the cut with no `[Unreleased]` link is refused;
  - lines past the last the cut writes, a blank one first, are named by the first that is not blank;
  - the new section's heading on another day, or with more on its line, is refused;
  - a first cut with no blank line, or two, before the links passes, and a first cut's section running into the links is refused;
  - an `[Unreleased]` link before a line of text is refused as unread, not called missing.

  The two rows from before that render a cut, one with an older section and one with none, now also pass the new check.

**Why.** SMD-5296 made the cut read its output against its fragments before writing, but in CHANGELOG.md it compared only the new section and the text above `## [Unreleased]`. Measured on main (33672e9aa), each of the ticket's five changes gave `outputProblems` no problem. Both of SMD-5296's review passes named the gap.

**Held.**
- **v2.3.0's cut, replayed.** In a scratch clone at v2.3.0's version commit `df52d5a9a`, this branch's script, run with `--write`, writes what the real cut (`e2c963522`) wrote, except for the day the cut runs (the `## [2.3.0] -` heading and releases.json's `date`) and releases.json's build sha.
- **The dry run refuses each of the five changes.** In the same clone, `insertChangelogSection` was broken each of the five ways in turn. Each time, the dry run refused and named the change, and the tree stayed clean. Main's script, broken the same ways, passed all five.
- **The 14 cuts.** `changelogRestProblems`, replayed on each cut from 1.0.0 to 2.3.0 (the file at the cut's commit against its parent, the URL computed from releases.json before the cut), finds no problem in any of them. On each, the same file with its new link spoiled is refused.
- **Each part of the check is needed.** Twenty-eight mutants each took one part out of `changelogRestProblems`, out of `outputProblems`' read of the new section, or the call between them, and each failed at least one self-check row:
  - the body comparison, the link comparison, the section's place and the ending newlines;
  - the lines past the expected ones;
  - the Unreleased body taken out of the before, and the new section taken out of the after;
  - only the first new section taken out;
  - the `[Unreleased]` link rewritten in the expected list;
  - the new link taken from the plan, not from the output;
  - the missing `[Unreleased]` link refused;
  - link lines read only at the end of the file, blank lines among them, with any space or none after the colon;
  - the new section ending at a stray `[Unreleased]` line;
  - a line of white space, two blank lines together, a blank line before a bullet, and a heading with no blank line before it, refused in the new section;
  - the new section running into an older one, or into the links, refused;
  - the heading line held to the plan's date;
  - lines past the last named by the first that is not blank;
  - the blank lines before the links read as the body's;
  - an `[Unreleased]` link off the end of the file refused as unread;
  - the plan's URL held to where the `[Unreleased]` link before the cut compared from;
  - an `[Unreleased]` link the cut cannot read named as such;
  - `outputProblems` calling the function.
- **The new section's layout on the 14 cuts.** The same replay reads each cut's new section through `outputProblems`, with the date its heading carries; none has a blank line out of place or more on its heading line. On each, the section with one blank line taken out before its first heading is refused.

**Held by no row.** `buildPlan` passing its compare URL and date to the check is held only by the scratch clone's runs. The self-check does not run the plan.

**Tidied while the files were open.** After three review passes, one tidy reader's fifteen items: six comments in the script rewrapped or made true of the code as the passes left it (`differ`'s three messages, the lines `follows` can be, the self-check's opening sentence), and nine sentences of this record reworded, no fact changed.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The Changelog said a doubled or moved section passed check-consistency and CI; check 17a refuses versions that are not newest-first | cold-read | the Changelog names what passed which check |
| 1 | Lines after a line beginning `[Unreleased]:` inside the new section, and extra blank lines in it, were read by neither check | cold-read | the section ends at such a line for this check too; the section's read refuses white space alone and two blank lines |
| 1 | The ending message counted one blank line too many, and a row held the wrong count | cold-read | it counts newlines, and the row holds both counts |
| 1 | Where lines ended too soon, the message named a line that matched and said the file ends | cold-read | it names the last line there and the line the cut should write next |
| 1 | A blank line among the links, or no space after a link's colon, made the check refuse a right cut, its message asking for the stale link | cold-read | the link block takes both, as check 17a and the renderer do |
| 1 | The doc comment said the cut rewrites two links; it rewrites one and adds one | cold-read | reworded |
| 1 | With blank lines among the links, the moved-link row passed only because a body message held the words it looked for | run-it | the row moves the link into an older section and looks for both messages |
| 2 | The Changelog said a dropped line passed check-consistency; check 17b refuses a section that no longer names one of its release's tickets | cold-read | the Changelog names only what passed both |
| 2 | The Changelog said a stray line in the new section passed `--write`; the section's read already refused one that is no heading and no bullet | cold-read | the Changelog names the blank-line layout instead |
| 2 | A missing blank line in the new section, before a heading, after its heading line or before the older section, was read by no check | cold-read | the section's read holds every blank line to the ones the cut writes, and the rest check wants the blank line before an older section |
| 2 | A plan that read the wrong last release wrote a compare link the check took, since the check held the link only to the plan's own URL | cold-read | the URL must compare from where the `[Unreleased]` link before the cut did |
| 2 | An `[Unreleased]` link with a space after it was reported as no `[Unreleased]` link | cold-read | the message names the line and the shape the cut reads |
| 2 | The doc comment said the section's end at the links is where `outputProblems`' read stops; that read stops at a heading or an `[Unreleased]:` line | cold-read | reworded |
| 3 | Text after the links made the check refuse a right cut, with a message asking for the stale `[Unreleased]` link and another calling it missing | cold-read | a file whose `[Unreleased]` link is not in the run of links that ends it is refused as unread, the message naming the line |
| 3 | A first cut with no blank line, or two, before the links was refused, though the cut writes one | cold-read | the blank lines before the links are the body's, so a first cut's are its Unreleased body; the section must not run into the links |
| 3 | The new section's heading line was read by no check: a wrong date passed | cold-read | the heading is held to the plan's date |
| 3 | The message for an older section doubled named a blank line | cold-read | the lines past the last are counted and named by the first that is not blank |
| 3 | The doubled-section row no longer reached the new naming, so a mutant of it lived | mutant | a row whose extra lines start with a blank line |
| tidy | The stray-`[Unreleased]` row put its line before `### Fixed`, cutting a bullet off the section, so main's checks refused that cut too and the row did not show the gap | cold-read | the row puts the line after the section's last bullet, a cut main's `outputProblems` takes and this one refuses |
