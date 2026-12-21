# 765. The release assembler checks what a cut would write against its fragments, and refuses a cut that would say something else (SMD-5296)

**What changed.**
- **`scripts/assemble-release.ts` `outputProblems`** reads the change files and the new CHANGELOG.md as text, not through the functions that rendered them, and the fragments through fragments.ts's parsers, check 16's, as the cut does. With white space folded in the records, the headings and the bullets, it checks that:
  - each fragment's record is exactly one of the change files the cut writes, the `# N. ` heading aside, and each of those files is one fragment's record;
  - the new version's section holds one bullet per fragment, its `## Changelog` text under its type's heading, and nothing else but type headings;
  - the text before `## [Unreleased]` is as it was, and appears exactly as often as the file before the cut held it plus the copies the new entries carry.

  It compares no more of CHANGELOG.md: the older sections, the Unreleased heading's body and the compare links are only searched for the opening text.
- **The cut's plan calls it** once the output is rendered, before a file is written. A cut with a problem is refused with every problem listed, each naming the fragment, the change file or the text; the dry run refuses it too, as it refuses everything else the cut can find by reading.
- **Twelve self-check rows:** a cut rendered by the assembler's own functions matches, and so does a short preamble (`# Changelog`) beside an entry naming `## Changelog`; a record cut short, a record in two files, a file holding more than its record, a changelog entry changed, an entry lost, an entry under another type's heading, a heading that is no type, a stray line in the section and the opening text changed are each refused; and SMD-5294's replacement string, replayed on a `` `$tag$` `` entry, is refused, naming the fragment and the opening text found twice.
- **Brain Checks' repo-consistency job runs `assemble-release.ts --self-check`, and db/ci-parity.sh with it.** Nothing ran it before: SMD-5294's record says check-consistency does, and it doesn't.

**Why.** `--write` turned fragments into files and nothing compared the two. v2.3.0's first cut (OB1 PR 1080) wrote SMD-3330's changelog line cut short, with CHANGELOG.md's opening text pasted into it, and `--write`, check-consistency and CI passed it (SMD-5294). SMD-5294 fixed that cause; another slip in the rendering would pass the same way. Check 17 pairs a version's tickets as a set and reads no text (SMD-4645).

**Held.** In a scratch clone at `df52d5a9a`, v2.3.0's version commit, the tree its real cut ran on:

| Script | `--write` |
| --- | --- |
| As it was there, SMD-5294's fix taken out | wrote the cut, the opening text 3 times in CHANGELOG.md |
| This change's | wrote the cut; the tree equals the real cut's, `e2c963522`, but for releases.json's build sha |
| This change's, SMD-5294's fix taken out | refused, 27 problems, one naming `smd-3330.md`'s entry; nothing written |

Each check taken out of `outputProblems` in turn, and white-space folding taken out, fails at least one self-check row:

| Mutant | Rows failed |
| --- | --- |
| No problem for a record in no file | 1 |
| No problem for a record in two files | 1 |
| No problem for a file holding no record | 1 |
| No problem for a lost changelog entry | 4 |
| No problem for a stray bullet | 1 |
| No problem for a stray line | 1 |
| An entry matched under any heading | 1 |
| No problem for a heading that is no type | 1 |
| No problem for the opening text changed | 1 |
| No problem for the opening text's count | 1 |
| The opening text's count leaving out the entries | 1 |
| No white-space folding | 3 |

A dry run on main (eight pending fragments) passes the new check.

**Held by no row.** Three of the check's refusals: a CHANGELOG.md with no section for the version, a bullet under no heading, and a CHANGELOG.md with no `## [Unreleased]` heading before the cut, which `insertChangelogSection` refuses first.

**Tidied while the files were open.** After two review passes, nine comments in `assemble-release.ts` and six sentences here say what the code does since pass 1: white space folded in the records, headings and bullets alone; the rest of CHANGELOG.md only searched; a bullet's key without `### `.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The section's headings were read as any `### ` line, and an entry matched whatever heading it sat under: a fragment's entry moved under another type's heading, or a heading renamed to no type at all, passed | cold-read | each bullet is counted under its heading, a fragment's entry is looked for under its type's, and a heading that is no change type is refused |
| 1 | The opening text was counted anywhere in the file, so a short one (`# Changelog`) was counted again inside an entry naming `## Changelog`, a false refusal; counting it only where it starts a line would miss SMD-5294's copy, pasted mid-line | cold-read | the count must equal the file's before the cut plus the new entries' own |
