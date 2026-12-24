# 748. The release assembler writes a fragment's changelog line as it is, dollar patterns included (SMD-5294)

**What changed.**
- **`scripts/assemble-release.ts` `insertChangelogSection`** passes its two replacements as functions: the release's section under `## [Unreleased]`, and the compare links. In a replacement string JavaScript reads `` $` ``, `$'`, `$&`, `$1` and `$<name>` as patterns, so a fragment's text was rewritten where it held one.
- **A self-check row:** a section and a compare link holding every pattern (`` $` ``, `$'`, `$&`, `$1`, `$$`, `$<g>`) go in verbatim, and the file's preamble appears once. check-consistency runs the self-check.

**Why.** The review of v2.3.0's cut (OB1 PR 1080) compared each deleted fragment with what the cut wrote: 199 of 199 records were whole, and 198 of 199 changelog lines. SMD-3330's line holds `` `$tag$` ``. Its `` $` `` became "everything before the match", CHANGELOG.md's whole preamble, which was pasted into the 2.3.0 section, and the entry lost its opening words. check-consistency passed on that tree: check 17 pairs a version's tickets as a set (SMD-4645).

**Held.**

| Mutant | Fails |
| --- | --- |
| The section's replacement as a string again | the self-check's new row |
| The compare links' replacement as a string again | the self-check's new row |

**Not changed.** `release-artifacts.ts`'s replacements are fixed literals with no outside text in them.
