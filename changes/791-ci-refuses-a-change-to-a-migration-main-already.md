# 791. CI refuses a change to a migration main already has (SMD-5347)

**What changed.**
- **`scripts/check-migration-edits.ts`**, a new script. Its rule is one pure function, `editProblems`, over a change list: a migration file that is modified, deleted or changed in type is refused (a conflicted one, mid-merge, reads as modified), each named once with what was done to it. A migration file is the core's, `db/migrations/NNN_<name>.sql`, or a plugin's, `plugins/<name>/migrations/NNN_<name>.sql`, which `db/migrate-plugins.ts` applies under the core's naming rule and refuses the same way once edited. An added file passes, and so does a modification whose text is unchanged at HEAD, in the index and on disk (its mode alone), since both migrators hash the text. The change list is read from HEAD, the index and the working tree's tracked files, each against HEAD's merge base with `origin/main` and read with `--name-status -z --no-renames` as `scripts/check-landing.ts` reads a landing, with that script's parser:
  - a renamed migration shows as its deletion, so it is refused;
  - a migration only the branch has, renumbered before it merged, shows as an addition alone, so it passes;
  - in CI's pull_request checkout all three are GitHub's merge of the pull request into `main`, so the merge base is `main`'s head and the list is the pull request's change; on `main` itself the list is empty;
  - locally an edit not yet committed is read, staged or not, and so is one committed or staged that the working tree has put back, which a push or a commit would still carry to CI; a pass says to fetch the project's `main` first, since a migration `main` gained after the last fetch, merged into the branch, reads as the branch's own;
  - with no `origin/main` to read, it exits 2 and says what it needs; a failure of its own probes is exit 2 too.

  The refusal says what a brain that applied the file meets for each kind of change, and to add a new migration instead. Where a deleted migration's plugin directory has no file left in the index (the retirement committed or staged), it names the plugin and adds that retiring or renaming one whole is a maintainer's call.
- **Sixteen self-check probes**, run before the git reading: a modified, a deleted, a renamed and a type-changed migration `main` has each refused; one file in two lists named once, and one modified at HEAD and deleted on disk named once, by HEAD's list; a release cut's version commit editing `main`'s highest stamp refused; two edits both named in order; a plugin's migrations modified, deleted and turned into a link, all refused and named; an added migration, a cut adding its own stamp and a plugin's added migration passing; files under `db/migrations/` that are no migration, files beside a plugin's migrations that are none, and migration-shaped names elsewhere, passing; nothing passing. Beside them, a modification with its text unchanged passes; a plugin whose directory is gone is named as retired, once, and one still there and a core migration are not; and the parser reads a migration path with a space.
- **A `Repo consistency` step**, after the landing check, runs it on every event. That job already checks out the whole history, so `origin/main` is there. **`db/ci-parity.sh`** runs the same line, and check 35 holds the two together. Check 53's list says the script names a fragment in one probe and reads no record.
- **MAINTAINING.md**, beside the frozen migrations' rule, says a migration on `main` that no release has frozen yet is held too, and so is a plugin's.

**Not as the ticket wrote it.** The ticket asked to read against the pull request's base (`BASE_REF`). The script reads `origin/main` instead: `db/ci-parity.sh` cannot read the event, and check 35 holds a parity line to the step word for word, which is also why `check-landing.ts` is excused from parity. A pull request into another branch is held to `main`'s migrations, the stricter reading.

**Why.** `migrate.ts` refuses a recorded migration whose file changed since it was applied, and `migrate-plugins.ts` a plugin's, and check 17c held only the core migrations a release froze. A pull request editing any other migration on `main` would pass CI, and every brain that runs `main` (the canary) would report drift after the merge and stop migrating. SMD-5342's dry run had one path in: a cut branch whose version commit edits `main`'s stamp gets no advice, and `--write` takes it. It had not happened: no commit on `main`'s first-parent line has changed a migration its parent had (below).

**Held.** In a scratch clone, with `origin/main` pinned to `main`'s head (9d5e3c41e) and this script committed on top, each case a branch:
- a branch modifying `169_parent_of_link.sql` exits 1 and names it; one deleting it, one renaming it to 170, an edit to it not yet committed, a committed edit the working tree has put back, an edit staged and then put back on disk, and a merge left conflicted on it, exit 1 naming 169;
- a branch adding `170_x.sql` exits 0, and so does the same branch after renumbering its 170 to 171; a commit changing 169's mode alone exits 0;
- a branch modifying `plugins/example/migrations/001_notes.sql` exits 1 and names it; one adding `plugins/example/migrations/003_x.sql` exits 0; one retiring `plugins/example` whole exits 1, naming it and saying that is a maintainer's call, and so does that retirement staged and not committed; one deleting a single migration of a plugin it keeps exits 1 with no word of a retirement;
- a cut-shaped branch whose version commit edits `168_schema_version.sql`, `main`'s highest stamp, exits 1 naming it; one adding its own `170_schema_version.sql` exits 0;
- GitHub's merge of an editing branch into a `main` that has moved on exits 1;
- a branch behind `main`, which has since added a migration, exits 0;
- `main` itself exits 0, a clone with no `origin/main` exits 2, and a local pass says to fetch first.

Over `main`'s first-parent line at 9d5e3c41e, each commit read against its first parent as the step would read it: 1,355 commits (1,184 merges), none refused; no commit there has changed a plugin's migration either, of the 14 plugin migrations added. The control: the 175 commits that added a migration, the core's or a plugin's, each addition read as a modification, are all refused.

Thirty-one mutants, each caught. Fifteen of the rule, each failing a self-check line: a modified, a deleted, a type-changed migration let through; an added one refused; a mode change read as an edit; the file pattern loosened four ways; a plugin's migrations let through; a plugin directory read at any depth; a file in two lists named twice, or by the last list rather than the first; a plugin still there read as retired; only the first problem named. Sixteen of the git reading, each failing a case of the clone: the rule never called; the diff read from `origin/main` rather than the merge base; renames detected; HEAD read alone; the index left out; the working tree read alone; the text compared on disk alone, or not at HEAD, or not in the index; the text never compared, either way; no word on a plugin retired whole; a retirement read from any deleted plugin migration, or from HEAD alone; no fetch hint; a missing `origin/main` read as a pass.

**Not done.**
- **A plugin retired or renamed whole is refused**, its migrations being deleted: a brain that enables it keeps its schema and its ledger rows, so retiring one is a maintainer's call this step does not make, and it says so. It has not happened on `main`.
- **No way past the rule.** A migration on `main` that failed on a brain inside its transaction was never recorded there, so editing it in place would be safe and can be the only fix; and one the canary applied that fails on a new brain can be fixed only in place, since no later migration runs after it. The step refuses both edits, and refuses a revert of a merged pull request that added a migration, its deletion being one. None of these has happened on `main` (above).

**Tidied while the files were open.** After four review passes, one tidy reader's eighteen items: six comments in the script made true of the code the passes left (what a push carries, what each list reads, the docs of the probes, the self-test and the retirement), the step's comment and MAINTAINING.md's sentence reworded, and ten sentences of this record made plainer, no fact changed.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The local run read HEAD alone, so an edit not yet committed passed, and gave no word that `origin/main` may be stale | cold-read | the working tree is read, and a local pass says to fetch first |
| 1 | A mode change alone was refused as a modification, though `migrate.ts` hashes the text | cold-read | a modification whose text at the base is the text on disk passes |
| 1 | The refusal gave `migrate.ts`'s drift as the reason for a deletion, which it does not report | cold-read | the message, the script's header and the Changelog say what each kind of change does to a brain |
| 1 | A plugin's migrations are not held, and a probe made that look deliberate | cold-read | held on the maintainer's word, beyond the ticket: the file pattern takes `plugins/<name>/migrations/`, with probes, clone cases and two mutants |
| 1 | No way past the rule for a migration every brain failed to apply | cold-read | recorded under Not done |
| 2 | Retiring or renaming a plugin whole deletes its migrations, so it is refused, and the refusal's "add a new migration" does not fit it | cold-read | the refusal says a plugin retired or renamed whole is a maintainer's call; recorded under Not done |
| 2 | The renumbered-migration probe was an addition, the same shape as the added-migration probe | cold-read | its label says what it is; the clone case holds the renumbering |
| 2 | A committed edit the working tree had put back passed locally, though CI refuses it; the fetch hint did not fit an `origin` that is a copy of the project | cold-read | HEAD and the working tree both read, the text compared at HEAD and on disk; the hint names the project's `main` |
| 3 | Pass 2 also refused a conflicted migration as its own status, which neither of its two diffs prints: a conflicted migration reads as modified and was refused already | cold-read | the status, its probe and its mutant taken out; pass 2's row corrected; a clone case holds a real conflict |
| 3 | One file named twice when the lists gave it two statuses | cold-read | each file named once, by the first list that refuses it |
| 3 | The plugin-retirement words showed for any deleted plugin migration, the plugin kept | cold-read | they show only where the plugin's directory is gone at HEAD, naming it |
| 3 | An edit staged and then put back on disk passed locally, though committing it carries it to CI | cold-read | the index is read too, and the text compared there |
| 3 | The step's comment said the working tree alone, and a pass with a mode change said "no migration main has among them" | cold-read | reworded |
| 3 | Not done left out a migration the canary applied that fails on a new brain | cold-read | named there |
| 4 | No mutant took the text's comparison at HEAD alone out, so nothing showed it is needed | cold-read | that mutant, caught by the clone's committed edit put back in the working tree |
| 4 | Pass 3's row said no diff read prints a conflict's status; pass 3's own index list prints it | cold-read | pass 3's row speaks of pass 2's two diffs alone, and the script's header says the index's list gives U, which is no status here, and the working tree's M refuses it |
| 4 | `BASE_REF` held `origin/main`, the name the workflow gives the event's base | cold-read | renamed `MAIN_REF` |
| 4 | A plugin's retirement staged, not committed, got no word of it locally | cold-read | a retirement is read from the index, committed or staged; a clone case and a mutant |
| 4 | One probe was the added-migration probe again under another label | cold-read | taken out |
| 4 | Not done left out the revert of a merged pull request that added a migration | cold-read | named there |
| tidy | Pass 4's row said pass 3's row names the index's U, which it does not | cold-read | the row says what each of the two says |
| tidy | The checkout's comment gave the landing check alone as why the job takes the whole history | cold-read | a line beside it names this step too |
