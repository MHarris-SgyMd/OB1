# 882. check-consistency counts a released ticket's changelog entries against its records (SMD-4645)

**What changed.**
- **`scripts/check-consistency.ts` check 17b** reads each released section's entries: a list item at the line's start and the lines Markdown reads as its own (a wrapped line, an indented paragraph), each as the tickets it names. Prose between the headings is no entry. For each ticket of a release (releases.json's `tickets`), the section has at least as many entries naming it as the release's range of numbered records (its `changes`, the numbers the cut assigned) has titles ending in it. A ticket the section names nowhere stays the set's finding, said once, and so does a title's ticket the release does not list. A release that records no `changes` fails, since its records cannot be counted; the release step has written one since SMD-1860.
- **`scripts/fragments.ts` check 16** refuses a record's title that ends in a ticket the front matter does not list, as it refused the Changelog line naming one. A numbered record's tickets are its title's, and its entry names the front matter's alone, so such a title made a record the count found no entry for: a fragment `[SMD-3306]` titled `(SMD-2726 / 3306)`, cut beside one of SMD-2726's own, would have failed 17b on the release step's own output. The release step runs the same rule, so it refuses that fragment too. `changes/README.md`'s template says "and no other".
- **Each 17b message carries its own tickets**, so the count's say SMD-4645 beside SMD-1804; the caller adds none.
- **The probes** hand 17b a list of numbered records, each its number and its title's tickets, where they handed it a set of tickets. Their variable is renamed to say so, and check 54's count of this file's lines that keep the old name drops from 64 to 55.

**Why.** Since SMD-4630 one pull request of a ticket may ship a record of its own, so a ticket can have several entries in one version, and its set of tickets survives the loss of all but one. The review of SMD-4630 rehearsed a cut of 2.3.0 in a scratch clone: deleting one of SMD-2435's five entries from CHANGELOG.md, the checker said nothing new; deleting SMD-4630's only entry, it failed. The release step writes CHANGELOG.md itself, one entry for each record it numbers, naming the fragment's front-matter tickets. Check 16 now holds the record's title to end in exactly those, so a cut the step writes fits the count, and an entry goes missing only by a later hand edit or a bad merge of that file. Before that rule, a title could end in a ticket the front matter left out, and the step's own cut could fail the count (found by the review of this change).

**Every release on main, measured before it was held.** Each of the thirteen sections, 1.0.0 to 2.2.0, has as many entries as its range has records (444 records, changes 104 to 547), and no ticket is short. Three tickets have more than one record in one release: SMD-1298 two in 1.1.0, SMD-2134 three in 1.4.0, SMD-3306 two in 2.1.0. None needed an exception.

**Verified on this tree**, each edit made to CHANGELOG.md alone and put back after:

| Edit | The checker says |
| --- | --- |
| One of SMD-3306's two 2.1.0 entries deleted, the work thread's | release 2.1.0 has 2 numbered records of SMD-3306 (changes 499, 504) but 1 entry names it; nothing else new |
| The other one deleted, the judged relations', which is SMD-2726's only entry too | the set's finding for SMD-2726, and the count's for SMD-3306 |
| One of SMD-2134's three 1.4.0 entries deleted, which is SMD-2302's only one too | the count's 3 records of SMD-2134 (changes 219, 231, 240) against 2 entries, and the set's finding for SMD-2302 |
| SMD-4363's only 2.2.0 entry deleted, the control | the set's `release 2.2.0 lists SMD-4363 but its CHANGELOG section does not`, once |

**Held.** Each mutant put back and run alone, but where its row says it ran with another:

| Mutant | Fails |
| --- | --- |
| The count's finding switched off | the four probes of a lost entry |
| The range ignored, each record of a ticket counted to every release | the probe of a ticket's records in two releases, and the tree |
| Every line that is not a heading read as an entry | the probes of a ticket named again in prose and of a paragraph after a blank line |
| A wrapped entry's further lines dropped (run with the next) | the probes of two wrapped entries and of an indented second paragraph |
| A release with no `changes` passed uncounted | its probe |
| The count reading every ticket a title ends in, not the release's alone | the probe of a title's ticket the release does not list, named in prose: the set's finding twice over |
| That, and the guard skipping only the release's unnamed tickets, as the first draft did | the probe above, and the probe of the review's case: a record titled `(SMD-2726 / 3306)` in a release of SMD-3306 alone |
| The title's extra ticket let through (run with the first of these three) | check 16's probe of a title ending in a ticket the front matter does not list |

**Not changed.**
- An entry whose words were changed but that still names its ticket passes, as SMD-5294's cut left one: the count reads tickets, not text.
- More entries than records pass. The count is a floor, as the ticket asks: an entry may name a ticket in passing, and the set already holds every ticket a section names to releases.json.
