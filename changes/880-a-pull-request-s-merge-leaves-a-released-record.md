# 880. A pull request's merge leaves a released record as the release wrote it — the landing check reads the merge, where git puts a slice's lines into the numbered file (SMD-4656)

**What changed.**

- **The landing check reads the merge.** `scripts/check-landing.ts` now also works out what the pull request's merge into its base does. It runs `git merge-tree --write-tree` of the head into the base: git's default merge, renames followed as GitHub's merge follows them. It diffs that tree against the base, renames off, under `changes/`. It does this only when the pull request's own changes touch `changes/`, since otherwise its merge changes no record.
- **The rule, `releasedRecordProblem`.** It refuses a change there to a numbered record whose number lies inside a release's `changes` pair in the base's `releases.json`. Two landings are set aside, as the maintainer decided on 2026-12-16:
  - a release cut, read from the pull request's own changes as the fragment rule reads one;
  - a retitle, which moves the index with it: the block between `changes/README.md`'s markers differs between the base and the merge.

  Records 18–103 predate the release step and lie in no release's range, so they stay open to edits.
- **The refusal says what to do.** It names each record, what the merge does to it, its number and the release that carries it. It says to ship the pull request's own slice as a new pending record, `smd-NNNN-<piece>.md`, with a title of its own: merge main, put each numbered file back as main holds it (`git checkout origin/main -- <path>`), and write the slice's section into the new record.
- **The docs.** `changes/README.md` says, under "A ticket that lands as several pull requests", what a pull request does when a release numbered its ticket's record while it was open, and its "Held by" names the landing check. CONTRIBUTING.md's "Changelog & versioning" names the new refusal. The CI step that runs the check, in brain-checks.yml, keeps a name and comment that tell of the fragment rule alone: the agent runner's sessions change nothing under `.github/`, so renaming it is left to the maintainer.
- **`--self-check`** runs the probes and the scenes without a range. A landing run runs them first, as it ran its probes before.
- **The consistency checker's job map** says what the landing check now reads through git: the index block and `releases.json`, at the base and the merge, never the checkout's records.

**Why.** A release cut turns each pending record into a numbered file and removes the pending one, which git sees as a rename. A branch cut before the release had added a section to its ticket's pending record. Merged after the release with git's defaults, the merge followed the rename and put the lines into the numbered file, with no conflict. The landing check read only the pull request's own diff, which showed the pending record extended, so it passed. The released record changed after its release, and the ticket's next pull request shipped no pending record for the release after: the release step said "nothing to release". A review of SMD-4630 found it in a scratch clone.

**Held.** The landing check's self-test runs before every landing run and under `--self-check`, and exits 2 when it fails:

- 18 probes of `releasedRecordProblem`: the lines a merge puts in a numbered file, a record edited, deleted or added at a released number, two records named, a range's first and last numbers, a record before the first range and one past the last, a release cut, a manifest edit that is no cut, a retitle with its index and one without, the slice's own record, and names that only look numbered;
- probes of the manifest reader (a release with no `changes` pair carries none; text that is no list is refused) and of the index block;
- five scenes on a scratch repository, where a cut numbers a pending record:
  - a slice cut before the release and merged after it, the case the review found: refused, naming the numbered file;
  - the cut itself: passes;
  - the slice as the refusal asks, main merged, the numbered file as main holds it and a record of its own: passes;
  - a released record edited on a branch cut after the release: refused;
  - a retitle with its index: passes.

Three mutations each failed the self-test:

- with the rule turned off, ten probes and both refusing scenes failed;
- with the pull request's own diff read in place of the merge, the first scene alone failed, the defect as found;
- with the index never moving, the retitle scene failed.

Run on real ranges, PR 1210's landing and the 2.4.0 cut both pass.

**Not taken.**

- **Predicting the rename from the change lists**, as a pending record the pull request extends that the base deleted since the merge base. It guesses at git's similarity threshold. It also misses a branch that merged main first, whose own diff then shows the numbered file; reading the merge covers both.
- **Setting a retitle aside whenever `changes/README.md` changes.** A pull request that edits that page's prose, as this one does, would then pass with an extended record. The index block is what a retitle moves.
- **The rewrite case.** There the merge stops on a conflict, and keeping the file brings back a pending record with a released record's title. Check 15 refuses that title already (SMD-4630).
