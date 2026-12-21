# 761. The agent runner puts a run's commits on `main` as GitHub has it, and gates them again, when `main` changed a workflow file after the run's base (SMD-5306)

PR 2 of SMD-5306. PR 1 (OB1 PR 1089) made the runner say why GitHub refused such a push. This PR mends the push.

**What changed.**

- **`github.ts`.** The App's client gains `fetchMain`. It reads the bare repository's config as the push does, mints a token, and fetches `refs/heads/main` from GitHub into `FETCH_HEAD` alone (`fetchMainCommand`). No ref is written, so the bare repository keeps `main` and the runner's `agent/` branches, and its sweep has nothing new to delete. Hooks are off, and the fetch takes no tags, no submodules and no maintenance. The token is in git's environment and is revoked after. It gives `FETCH_HEAD`'s commit, or a failure in words with no token.
- **`rebase.ts`** is new.
  - `workflowsEntry` reads the `.github/workflows` entry at a commit (type, mode and id), or none.
  - `rebaseOnto` puts the commits `base..head` on a new base, oldest first. Each tree comes from `git merge-tree --write-tree --merge-base=<the commit's parent>`. Each commit is made with `git commit-tree -F`, its message the original's, and it is checked byte for byte on the new object. The bot is author and committer, unsigned; both dates are the rebase's.
  - A conflict is exit 1, and the commit is named. Nothing is checked out, no hook runs and no ref moves.
- **`run.ts`.**
  - **`ontoMain`** runs after the gate passes and before the suites, when the run has `mainNow` (a run asked to publish). Where `main` is a new commit whose workflows differ from the gated commit's, it puts the commits on it and moves the branch there, while the branch is still at the gated commit. It then gates the new commit with that `main` as its base.
    - Passed: the suites, the diff's stat and the publish use the new commit. `Publishable.base` is that `main`.
    - A conflict, a git failure or a failed gate: the record's `rebase` says which, the branch moves back, and the gated commit goes on. GitHub refuses its push, and PR 1's words say why.
    - A `main` unread, equal to the base, given as no commit id, or holding the same workflows: the gated commit goes on, with a note where there is something to say.
  - **The gate** is now `gateAt(base, commit)`, so it can run twice.
- **`record.ts`.** The record has `rebase`: `onto`, `from`, the outcome (`rebased`, `conflict`, `gate-failed`, `failed`), and the new `head`, the conflicting commit or the failed checks where they apply. The record's `base` stays the run's own.
- **`live.ts` and `publish.ts`.**
  - The PR body's base is the base the commit was gated on. When that is `main`, a line says why, names the run's base, and says that the worker and the review worked on the run's base.
  - The hand-back comment has a `Main:` line for a conflict, a failed gate or a git failure.
- **`live-run.ts`.** `withMainNow` gives the run's deps the App's `fetchMain` when the run publishes through a client that has one.
- **Tidied while the files were open.** After two review passes, `RebaseResult`'s failure is one type, with `conflict` naming the commit or null. `ontoMain` tests the read commit id with `rebase.ts`'s `OBJECT_ID`, where it had written the same pattern out again. The self-check's read counters come from one helper, and a row's variable is named for the case it tests.
- **Docs.** Step 7 of `docs/agent-runner.md` describes the read and the rebase. Step 9's PR 1 bullet now says what is left to that refusal, and decision 13's reasons follow. The runner's README has a `rebase.ts` entry.

**Why.** On 2026-12-14 the SMD-5097 run passed its gate, but GitHub refused its push: `main` had changed `brain-checks.yml` after the run's base, and GitHub reads a new branch against `main` as it is now. No retry mends that, since the branch's base stays where it was, so the work was stranded until a person published it by hand. A run lasts 25 to 40 minutes, and `main` merges often, so any run could meet it.

**Held.**

- The scripts typecheck passes, and so does every runner self-check CI runs.
- New rows check the following:
  - `rebase.ts` on fixture repositories: the workflows entry, present, absent or unreadable; two commits put on a new base, oldest first; a later commit that undoes an earlier one's line keeping it undone; a message with trailing spaces and no final line end kept byte for byte; the bot as author and committer, unsigned, with no encoding header; `main`'s workflows on the new head and the branch's files alone over `main`; no ref moved; a conflict naming its commit; the message's file removed both ways.
  - A run whose `main` changed a workflow: `main` read once; a new commit on `main` handed on, with `main` as its base; the record's `rebase`, `head` and note; the branch moved; the suites run once on the new commit; the diff's stat the branch's alone; the worker's message kept.
  - Runs that keep their commit: `main` with the same workflows, `main` at the base, a read giving no commit id, a read that fails (the token masked in the note) and a read that throws.
  - A conflict and a failed second gate: recorded, the gated commit handed on, the branch at it, the record's head and gate its own.
  - `fetchMain` against a local "GitHub": `main`'s commit given; no ref changed; no hook run; the token in the environment alone, minted once and revoked; its arguments; and a missing token, a failing fetch, a throw and a tampered config, refused before a token is minted.
  - The PR body's base and line, and the hand-back's `Main:` line for each outcome.
  - `withMainNow` wired only for a client that can fetch.
- 19 mutants, each removing one piece, fail their self-checks:
  - in `rebase.ts`: the message rewritten, no merge base given (each commit merged over the run's base), a conflict's tree taken, no bot identity;
  - in `ontoMain`: the workflows always read as different, the second gate skipped, the branch not moved back, no check of the commit id, a throwing read thrown on, the read never asked for;
  - in the run: the suites on the first commit, the diff's stat over the run's base;
  - in the body and comment: the base's line and the hand-back's `Main:` line dropped;
  - in the fetch: it writes a ref, it runs hooks, it skips the config check;
  - in the wiring: `mainNow` given to every run.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | No row held `--merge-base`. Over the run's base, which git picks itself, a later commit that undoes an earlier one's line gets it back with no conflict said, and the gate passes it: shown on a scratch repository, with and without the flag. | run-it | A row with such a branch; with the flag dropped, it fails. |

**Not taken.**

- **A second read after the suites.** A `main` that changes a workflow during the suites' minutes, or while a publish is owed, still meets step 9's refusal, said in PR 1's words. Reading again would mean gating and running the suites again, or publishing a commit the suites didn't run on.
- **The author date** of a rebased commit is the rebase's. The runner's git takes no environment, so `commit-tree` gets no `GIT_AUTHOR_DATE`, and the date tells a reviewer nothing the record doesn't.
- **The Verify item for a live run** (a live run whose base is behind a `main` that changed a workflow publishes) is a sighting, and is owed once this is on the runner's install.
